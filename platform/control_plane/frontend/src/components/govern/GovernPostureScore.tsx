/**
 * GovernPostureScore — Governance Posture Score display component
 *
 * Shows:
 * - Large circular gauge with overall score (0-100) and letter grade
 * - Color coding: green (A/B), yellow (C), orange (D), red (F)
 * - 6 dimension bars showing individual scores with weights
 * - Trend indicator (arrow up/down/flat), or "No trend recorded" when none was measured —
 *   see resolveTrendChip. There is no flat-arrow default; "Stable" is a measurement.
 * - Top 3 recommendations with impact estimate
 * - Mini sparkline over the recorded history span — see resolveHistorySeries
 *
 * Two independent honesty gates live here, on two different payloads, and both are exported
 * so they can be tested without rendering: resolveTrendChip (score payload) and
 * resolveHistorySeries (history payload).
 */

import { useState, useEffect, useMemo } from 'react';
import { ResponsiveContainer, LineChart, Line, YAxis } from 'recharts';
import {
  governPostureScoreApi,
  type DimensionScore,
  type PostureScoreResponse,
  type PostureRecommendationsResponse,
  type PostureHistoryResponse,
  type PostureDimension,
  type PostureGrade,
  type PostureTrend,
  type UnscoredReason,
} from '../../api/client';
import { Icon, type IconName } from './icons';
import { LiveDataBadge, MockDataBadge } from './DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from './KpiProvenance';

/** One plottable point: a score the backend actually recorded, at a parseable time. */
export interface HistoryPoint {
  timestamp: string;
  score: number;
}

/** Everything the sparkline needs, plus the copy that explains where it came from. */
export interface HistorySeriesState {
  /** Ascending by time. EMPTY whenever `measured` is false — never a partial series. */
  series: HistoryPoint[];
  /**
   * True only when the backend reported `live === true` AND sent at least one entry with a
   * parseable timestamp. Never derived from `scoreData.live`, and never from request
   * success.
   */
  measured: boolean;
  /** Heading above the sparkline. Only claims a 30-day window when it is not plotting. */
  label: string;
  /** Tooltip stating the basis: how many points, over what real span — or why none. */
  basis: string;
  /**
   * Whether the plotted points are STORED anywhere, read off the response's own
   * `persisted` field. `live` and `persisted` are different claims and both are needed:
   * `live: true` says these points are real calculations AVA performed, `persisted: false`
   * says the list holding them dies with the process, so the series is not a durable or
   * auditable record and a second request can legitimately return a different one.
   *
   * Tri-state, following the `persistenceOf` convention in PathJailEditor: a backend that
   * omits the field has NOT said "stored" — an absent `persisted` is `'unstated'`, never
   * `true`. Rendering `'unstated'` as stored is the whole reason this is three values.
   */
  persistence: 'stored' | 'ephemeral' | 'unstated';
  /**
   * The backend's OWN explanation, verbatim, or `null` when it sent none.
   *
   * This is the field whose absence from the UI was the defect: `/posture-score/history`
   * has always returned `HISTORY_NOT_PERSISTED_NOTE` — which says the store is process
   * memory, that each worker process holds a DIFFERENT list, and that the real span is the
   * process uptime rather than the requested window — and no surface rendered a word of
   * it. A note that reaches the payload and not the screen is the same defect as not
   * sending one.
   *
   * Never synthesised. The gate's `basis` carries AVA's own count/span prose; this carries
   * the backend's, and the two are kept apart so a backend that changes its storage story
   * changes the UI without a frontend edit.
   */
  backendNote: string | null;
}

/**
 * Fallback persistence copy, used ONLY when the response says `persisted: false` and sends
 * no `note` of its own. The backend's own `note` is always preferred and rendered verbatim.
 */
export const HISTORY_EPHEMERAL_FALLBACK_NOTE =
  'The backend reported that this history is not persisted but sent no explanation. Treat '
  + 'the series as this process\'s own recent calculations only: it does not survive a '
  + 'restart, and it is not a durable or auditable record of posture over time.';

/** Copy for a backend that did not state whether the history is stored. */
export const HISTORY_PERSISTENCE_UNSTATED_NOTE =
  'This response did not say whether the history is stored. "Cannot say" is not "stored" — '
  + 'do not treat the series as a durable or auditable record until the endpoint reports '
  + 'persisted: true.';

/** `persisted` → tri-state. An ABSENT flag is `'unstated'`, deliberately not `'stored'`. */
function historyPersistence(
  persisted: boolean | undefined | null,
): HistorySeriesState['persistence'] {
  if (persisted === false) return 'ephemeral';
  if (persisted === true) return 'stored';
  return 'unstated';
}

/** Human span for a millisecond duration, coarse on purpose. */
function spanLabel(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours < 1) return '< 1h';
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * Decide what the "30-day trend" sparkline is allowed to show.
 *
 * THE DEFECT THIS EXISTS TO CLOSE
 * -------------------------------
 * `GET /govern/posture-score/history` is honest: when the in-process history store is
 * empty it used to synthesise a series from `random.uniform()` with a built-in +0.3/day
 * improving slope, and it correctly stamped the payload `live: false`. This component threw
 * that flag away — it stored the payload, mapped `entries`, and rendered the line under the
 * card's only badge, which is gated on `scoreData.live`, NOT `history.live`. So a random
 * walk that always trended upward rendered under a green Live pill. It was reachable as a
 * cold-process race: `Promise.all` fires `score()` and `history(30)` concurrently, and the
 * history store is only appended to inside `calculate_posture`, so the history request can
 * answer before the score request has recorded its first point.
 *
 * The generator is gone from the backend, but this gate is the load-bearing half: any future
 * non-live series — a cache miss, a degraded store, a seeded fixture — must land in the
 * not-measured branch rather than on the chart.
 *
 * WHY THE SORT MATTERS
 * --------------------
 * The real store is newest-first (`_history.insert(0, entry)`), while the deleted mock
 * generator built its list oldest-first. The sparkline plots in array order, so the mock
 * happened to read left-to-right in time and a real series would have rendered
 * time-REVERSED — an improving posture drawn as a declining one. Sorting ascending here is
 * what makes the honest branch also the correct one.
 *
 * An entry whose timestamp will not parse cannot be placed on a time axis, so it is dropped
 * rather than plotted at an arbitrary position.
 *
 * `persisted` AND `note` ARE READ HERE
 * ------------------------------------
 * Both fields have always been on the payload and neither reached a screen. `live` gates
 * WHETHER the series may be plotted; `persisted` gates what the plotted series may be
 * CALLED, and they are independent — a live=true, persisted=false series is exactly what
 * this endpoint returns today, and it is real data that is nevertheless not a durable
 * record. They are surfaced as separate fields rather than folded into `basis` so each
 * consumer renders the storage caveat on the surface, not only in a tooltip.
 *
 * The gate's own prose deliberately no longer asserts the storage story. It used to say
 * "the store is in-process, so it starts empty after a restart" — correct today, but a
 * client-side hardcode that would have gone on claiming it after the backend started
 * persisting. The backend's `note` is now the source of that claim.
 */
export function resolveHistorySeries(
  history: PostureHistoryResponse | null | undefined,
  requestedDays = 30,
): HistorySeriesState {
  // Read off the payload for EVERY arm, including the not-measured ones: a response that
  // could not produce a series still tells the truth about its own store, and a surface
  // explaining why the chart is empty is exactly where that belongs.
  const persistence = historyPersistence(history?.persisted);
  const backendNote = history?.note ?? null;

  const notMeasured = (basis: string): HistorySeriesState => ({
    series: [],
    measured: false,
    label: `${requestedDays}-day trend`,
    basis,
    persistence,
    backendNote,
  });

  if (!history) {
    return notMeasured(
      'Not measured: the posture history endpoint returned nothing, so there is no series '
      + 'to plot. An invented line would be the only thing on this chart.',
    );
  }
  if (history.live !== true) {
    return notMeasured(
      'Not measured: the history endpoint reported live=false'
      + (history.source ? ` (source: ${history.source})` : '')
      + '. Nothing is plotted. AVA records a posture point each time the score is '
      + 'calculated, so a trend appears once at least two calculations have been recorded.',
    );
  }

  const series = (history.entries ?? [])
    .filter(e => Number.isFinite(Date.parse(e.timestamp)))
    .map(e => ({ timestamp: e.timestamp, score: e.overall_score }))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  if (series.length === 0) {
    return notMeasured(
      'Not measured: the history endpoint reported live=true but carried no entry with a '
      + 'usable timestamp, so no point can be placed on a time axis.',
    );
  }

  const span = spanLabel(
    Date.parse(series[series.length - 1].timestamp) - Date.parse(series[0].timestamp),
  );
  // A series shorter than the requested window is NOT a defect to hide: say so, and let
  // the backend's own note say why. `dropped` is the count of entries that could not be
  // placed on a time axis — a partial series must not read as a complete one.
  const dropped = (history.entries ?? []).length - series.length;
  return {
    series,
    measured: true,
    label: `Recorded history · ${span}`,
    basis:
      `${series.length} recorded posture calculation${series.length === 1 ? '' : 's'} `
      + `spanning ${span}, within the ${requestedDays}-day window requested. These are AVA's `
      + 'own recorded scores, not a reconstruction.'
      + (dropped > 0
        ? ` ${dropped} further entr${dropped === 1 ? 'y was' : 'ies were'} dropped for an `
          + 'unparseable timestamp, so this series is PARTIAL.'
        : '')
      // The storage caveat is the backend's to make, not this function's. It travels on
      // `persistence` / `backendNote` and is rendered on the surface, not buried here.
      + (persistence === 'ephemeral'
        ? ' This history is not persisted — see the note on the panel.'
        : persistence === 'unstated'
          ? ' The endpoint did not say whether this history is stored.'
          : ''),
    persistence,
    backendNote,
  };
}

// ════════════════════════════════════════════════════════════════════════════════════════
// THE TWO PUBLISH GATES FOR THE SCORE PAYLOAD, EXPORTED SO A GATE CAN DRIVE LOGIC
// RATHER THAN SCAN JSX.
//
// This repo's record is that a source assertion gets satisfied by the comment describing
// the line, so both decisions are functions and the JSX below is their only caller.
// `operations/ControlTrends.tsx` and `TrustStack3Layer.tsx` import them instead of forking
// a second copy — three surfaces render `overall_score` and they must not disagree about
// whether it is a finding.
//
// WHAT WAS WRONG, AND HOW IT WAS MEASURED
// ---------------------------------------
// Both numbers were rendered with provenance gated only on a BADGE. A badge qualifies
// where a figure came from; it does not stop `0` / Grade F / "Critical" in red from
// reading as a measured total failure, nor an emerald full-width `100` from reading as
// flawless. Read out of `backend/src/services/govern_posture_score_service.py` on
// 2026-11-20:
//
//   :347-351  `overall_score = ... if measured_weight > 0 else 0.0`
//   :375      `grade, grade_label = calculate_grade(overall_score)` → 0.0 gives F /
//             "Critical", which GRADE_CONFIG below paints `#EF4444`.
//   :399-404  the service's OWN note for that case: "NOT A MEASUREMENT: no dimension
//             produced a score from live data, so overall_score=0.0 and grade F are
//             placeholders required by the response schema, not findings".
//
// So on a full degrade this card published a red "0 / F / Critical" — an invented
// catastrophe — from a payload that explicitly disclaims it. The fabricable all-clear and
// the fabricable alarm are the same defect; withholding the COLOUR is as load-bearing as
// withholding the number.
// ════════════════════════════════════════════════════════════════════════════════════════

/**
 * Whether `overall_score` / `grade` / `grade_label` are FINDINGS rather than the response
 * schema's placeholders.
 *
 * THE GATE IS `measured_weight_pct > 0`, DELIBERATELY NOT `live`.
 *
 * `PostureScoreResponse.live` is `all_live` across all six dimensions
 * (`govern_posture_score_service.py:474`), so gating the headline on it would suppress a
 * legitimately PARTIAL score: on the reference account `live` is false purely because
 * `policy_coverage` reads a seeded harness inventory and `detection_breadth` reports its
 * source as the literal string "mock", while 30% of the weight is genuinely measured and
 * the 70.9 computed over it is a real figure. Withholding that would be its own dishonesty
 * in the other direction.
 *
 * `measured_weight_pct` is always genuinely computed (it is weight arithmetic over the
 * dimension list, not an AWS read), so it is the correct CAVEAT and never a claim. It is
 * also exactly the condition the service branches on: `measured_weight > 0`.
 */
export function overallScoreWasMeasured(
  score: Pick<PostureScoreResponse, 'measured_weight_pct'> | null | undefined,
): boolean {
  if (!score) return false;
  const pct = score.measured_weight_pct;
  return typeof pct === 'number' && Number.isFinite(pct) && pct > 0;
}

/**
 * Whether ONE dimension's `score` is a measurement of this estate.
 *
 * Mirrors the backend's own computed gate, `DimensionScore.scored` in
 * `backend/src/models/govern_posture_score.py:199-210` — `score is not None and live` —
 * which is the population `overall_score` is averaged over. It is re-derived here rather
 * than read off the wire because the field IS published (it is a pydantic
 * `@computed_field`) and is absent from the shared `DimensionScore` TypeScript interface
 * in `api/client.ts`, which is a contended file outside this change's scope. Deriving it
 * from the same two inputs cannot drift from the backend's definition; reading a field the
 * type does not declare would need a cast.
 *
 * A dimension with `score: 100.0, live: false` is NOT a lie — the backend publishes it on
 * purpose with `scored: false` so a reader can see it — but it is a true statement about a
 * seeded input, not about this account, and it must not wear the measured vocabulary
 * (emerald, a full-width bar) that the aggregate it is excluded from wears.
 */
export function dimensionWasMeasured(
  dim: Pick<DimensionScore, 'score' | 'live'> | null | undefined,
): boolean {
  return !!dim && dim.score !== null && dim.score !== undefined && dim.live === true;
}

/**
 * Tooltip for a dimension that produced a score from a source nobody read from AWS.
 *
 * Distinct from `unscoredTooltip`: there IS a number here, and the required action differs
 * — connect the dimension to real data, rather than assess some items or fix a raise.
 */
export function unverifiedDimensionTooltip(
  dim: Pick<DimensionScore, 'score' | 'source' | 'note'>,
): string {
  return (
    `Scored ${dim.score} from ${dim.source || 'an unreported source'}, which did not report `
    + 'a live AWS read. The backend EXCLUDES this from the overall score rather than '
    + 'averaging it in, so the figure is a true statement about that input and not a '
    + 'measurement of this estate. Shown without a score colour for that reason: an '
    + 'emerald bar here would read as a measured pass.'
    + (dim.note ? ` Backend note: ${dim.note}` : '')
  );
}

/** Grade colors and labels. */
const GRADE_CONFIG: Record<PostureGrade, { color: string; bg: string; label: string }> = {
  A: { color: '#059669', bg: 'bg-emerald-500', label: 'Excellent' },
  B: { color: '#10B981', bg: 'bg-emerald-400', label: 'Good' },
  C: { color: '#F59E0B', bg: 'bg-amber-400', label: 'Fair' },
  D: { color: '#F97316', bg: 'bg-orange-500', label: 'Poor' },
  F: { color: '#EF4444', bg: 'bg-rose-500', label: 'Critical' },
};

/** Dimension icons and labels. */
const DIMENSION_CONFIG: Record<PostureDimension, { icon: IconName; label: string }> = {
  policy_coverage: { icon: 'shield-check', label: 'Policy Coverage' },
  killswitch_ready: { icon: 'bolt', label: 'Kill-Switch' },
  audit_completeness: { icon: 'clipboard-list', label: 'Audit' },
  incident_response: { icon: 'bell-alert', label: 'Incidents' },
  validation_coverage: { icon: 'check-badge', label: 'Validation' },
  detection_breadth: { icon: 'magnifying-glass', label: 'Detection' },
};

/**
 * Human label for a dimension key that arrives as a bare string (unmeasured_dimensions,
 * failed_dimensions). Falls back to the raw key rather than dropping it.
 */
function dimensionLabel(key: string): string {
  return DIMENSION_CONFIG[key as PostureDimension]?.label ?? key;
}

/**
 * Tooltip copy for a dimension that produced no score.
 *
 * `nothing_assessed` and `calculation_failed` are different facts and this used to assert
 * the first for both ("These assessed no items"). A dimension that reached its backing
 * store and found it empty is a governance gap to close; a dimension whose calculation
 * raised is a broken integration to fix, and nothing at all may be asserted about it.
 *
 * Neither one is inside the score: the service excludes every null-score dimension from
 * both the numerator and the denominator of the weighted mean and renormalises by
 * measured_weight. An earlier version substituted an invented score on the exception path
 * (incident_response 75.0 with a fabricated 10 items / 7 compliant, detection_breadth
 * 33.3) which then counted as measured weight, so measured_weight_pct: 50.0 was itself
 * false. That is fixed in govern_posture_score_service.py, which is why this copy can say
 * "excluded" rather than hedging.
 */
function unscoredTooltip(reason: UnscoredReason | null | undefined): string {
  if (reason === 'calculation_failed') {
    return 'Not scored - this dimension\'s calculation failed, so nothing about it was verified. '
      + 'It is excluded from the overall score rather than given a default value. '
      + 'This is a broken integration to fix, not a governance gap.';
  }
  if (reason === 'nothing_assessed') {
    return 'Not scored - this dimension reached its data source successfully and found no items '
      + 'to assess. A measured empty result, excluded from the overall score rather than '
      + 'given a default value.';
  }
  return 'Not scored - the backend did not say whether this dimension assessed nothing or '
    + 'failed to compute. Either way it is excluded from the overall score rather than '
    + 'given a default value.';
}

/** Trend icons. Keyed by a MEASURED trend only — an absent trend has no entry here. */
const TREND_CONFIG: Record<PostureTrend, { icon: IconName; color: string; label: string }> = {
  improving: { icon: 'arrow-trending-up', color: 'text-emerald-500', label: 'Improving' },
  stable: { icon: 'arrow-right', color: 'text-slate-400', label: 'Stable' },
  degrading: { icon: 'arrow-down', color: 'text-rose-500', label: 'Degrading' },
};

/** What the trend chip is allowed to render. */
export interface TrendChipState {
  /** True only when the backend reported a trend direction it actually computed. */
  measured: boolean;
  icon: IconName;
  color: string;
  label: string;
  /** Pre-formatted delta, e.g. "+4.2". ALWAYS null when `measured` is false. */
  delta: string | null;
  /** Sign of `delta`, for colour. null whenever `delta` is null. */
  deltaDirection: 'up' | 'down' | null;
  /** Tooltip stating the basis: how many recorded calculations, or why there is no trend. */
  basis: string;
}

/**
 * Decide what the trend chip above the sparkline is allowed to say.
 *
 * THE DEFECT THIS EXISTS TO CLOSE
 * -------------------------------
 * `_calculate_trend` needs at least two previously recorded posture calculations to compare
 * against, and below that it used to return `(STABLE, 0.0)`. This chip rendered
 * `TREND_CONFIG[scoreData.trend]` unconditionally, so an empty history store produced a flat
 * grey arrow reading **"Stable"** — a measurement claim, under the card's badge, about a
 * store that had recorded nothing. The sparkline directly beneath it had already been fixed
 * to render "Not measured" for the very same empty store, so one card asserted both at once.
 * That contradiction is how it survived review: the chart was the thing being audited, and
 * the chip is the thing a reader quotes.
 *
 * It is the normal state, not an edge case. The history store is in-process and only
 * `calculate_posture` appends to it, so it is empty after every restart.
 *
 * `trend` is now nullable on the wire and null is the ONLY signal consulted here — there is
 * no "stable means maybe" heuristic, and no fallback direction. A `trend` value that is not
 * a key of TREND_CONFIG (a backend that grows a tri-state, a fixture carrying a string)
 * lands in the not-measured branch too, rather than indexing to `undefined` and crashing on
 * `.icon`.
 *
 * WHY THE DELTA IS GATED HERE AND NOT AT THE RENDER SITE
 * -----------------------------------------------------
 * The old condition was `scoreData.trend_delta !== 0`, which hid the delta on an unmeasured
 * trend only by the accident that the unmeasured default happened to be 0.0. A backend that
 * sent `trend: null, trend_delta: -2.0` — a half-finished change, a cache holding an older
 * shape — would have published a delta for a trend that does not exist. The delta is
 * therefore derived from this state and is structurally unreachable unless `measured`.
 */
export function resolveTrendChip(
  score: Pick<PostureScoreResponse, 'trend' | 'trend_delta' | 'trend_basis'> | null | undefined,
): TrendChipState {
  const notMeasured = (basis: string): TrendChipState => ({
    measured: false,
    // minus-circle is the codebase's "N/A / not applicable" glyph (see icons.tsx) and is
    // what NotMeasuredChip uses. Deliberately NOT a flat arrow: a horizontal arrow is the
    // symbol for "measured, and it did not move".
    icon: 'minus-circle',
    color: 'text-slate-400',
    label: 'No trend recorded',
    delta: null,
    deltaDirection: null,
    basis,
  });

  if (!score) {
    return notMeasured(
      'Not measured: no posture score payload, so there is nothing to read a trend from.',
    );
  }

  const config = score.trend ? TREND_CONFIG[score.trend] : undefined;
  if (!config) {
    const recorded = typeof score.trend_basis === 'number' && Number.isFinite(score.trend_basis)
      ? score.trend_basis
      : null;
    const countClause = recorded === null
      ? 'the backend did not report how many calculations are recorded'
      : `${recorded} ${recorded === 1 ? 'is' : 'are'} recorded in this process`;
    return notMeasured(
      'No trend has been measured, so posture is NOT being reported as stable. A trend '
      + `needs at least 2 recorded posture calculations and ${countClause}. AVA records a `
      + 'point each time the score is calculated, and that store is in-process — it is '
      + 'empty after a restart and is not shared between replicas, so this is the expected '
      + 'state on a freshly started backend rather than a fault.',
    );
  }

  // Measured. Only now may a delta be shown, and only a finite non-zero one: a rendered
  // "(+0.0)" adds nothing and reads as precision.
  const raw = score.trend_delta;
  const showDelta = typeof raw === 'number' && Number.isFinite(raw) && raw !== 0;
  const recorded = typeof score.trend_basis === 'number' && Number.isFinite(score.trend_basis)
    ? score.trend_basis
    : null;

  return {
    measured: true,
    icon: config.icon,
    color: config.color,
    label: config.label,
    delta: showDelta ? `${raw > 0 ? '+' : ''}${raw.toFixed(1)}` : null,
    deltaDirection: showDelta ? (raw > 0 ? 'up' : 'down') : null,
    basis:
      `Trend over the trailing period, compared against `
      + (recorded === null
        ? 'the recorded posture calculations'
        : `${recorded} recorded posture calculation${recorded === 1 ? '' : 's'}`)
      + '. Those are AVA\'s own scores from an in-process store, so the period they span is '
      + 'this backend process\'s uptime, not a fixed window.',
  };
}

/**
 * The trend chip. Two states, and the unmeasured one does not borrow the measured one's
 * vocabulary — no direction word, no arrow, no delta.
 */
function TrendChip({ state }: { state: TrendChipState }) {
  return (
    <div
      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg ${
        state.measured ? 'bg-slate-50' : 'bg-slate-100 border border-slate-200 cursor-help'
      }`}
      title={state.basis}
    >
      <Icon name={state.icon} className={`w-4 h-4 ${state.color}`} />
      <span className={`text-xs ${state.measured ? 'text-slate-600' : 'text-slate-500'}`}>
        {state.label}
        {state.delta && (
          <span className={state.deltaDirection === 'up' ? 'text-emerald-600' : 'text-rose-600'}>
            {' '}({state.delta})
          </span>
        )}
      </span>
    </div>
  );
}

/**
 * Circular gauge showing score and grade.
 *
 * `score`/`grade` ARE NULLABLE ON PURPOSE, and that is the whole fix. This component used
 * to take `score: number` and `grade: PostureGrade`, so there was no way to express "the
 * headline is not a finding" — the caller had to hand it the schema placeholder, and the
 * placeholder renders as a 0-length `#EF4444` ring with a 4xl red **0**, a red **F** and
 * the word **Critical**. Three independent alarm signals, none of them measured.
 *
 * Making the unmeasured state a null rather than a flag means a caller cannot forget it:
 * passing a number is passing a claim.
 */
function ScoreGauge({
  score,
  grade,
  unmeasuredTitle,
}: {
  /** null when `overallScoreWasMeasured` is false. */
  score: number | null;
  /** null exactly when `score` is null. */
  grade: PostureGrade | null;
  /** Why there is no figure. Rendered as the hover basis on the unmeasured arm. */
  unmeasuredTitle?: string;
}) {
  const measured = score !== null && grade !== null;
  const gradeConfig = measured ? GRADE_CONFIG[grade] : null;
  const percentage = measured ? Math.min(100, Math.max(0, score)) : 0;
  const circumference = 2 * Math.PI * 54; // radius = 54
  const strokeDashoffset = circumference - (percentage / 100) * circumference;

  return (
    <div className="relative w-36 h-36" title={measured ? undefined : unmeasuredTitle}>
      <svg className="w-full h-full transform -rotate-90" viewBox="0 0 120 120">
        {/* Background circle */}
        <circle
          cx="60"
          cy="60"
          r="54"
          fill="none"
          stroke="#E2E8F0"
          strokeWidth="8"
        />
        {/* Progress circle. NOT RENDERED AT ALL when unmeasured: a zero-length arc in a
            grade colour is still a colour claim, and a zero-length arc in rose is the
            "total failure" reading this gate exists to prevent. */}
        {measured && gradeConfig && (
          <circle
            cx="60"
            cy="60"
            r="54"
            fill="none"
            stroke={gradeConfig.color}
            strokeWidth="8"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={strokeDashoffset}
            className="transition-all duration-1000 ease-out"
          />
        )}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        {measured && gradeConfig ? (
          <>
            <span
              className="text-4xl font-bold"
              style={{ color: gradeConfig.color }}
            >
              {Math.round(score)}
            </span>
            <span
              className="text-xl font-semibold -mt-1"
              style={{ color: gradeConfig.color }}
            >
              {grade}
            </span>
            <span className="text-[10px] text-slate-500 mt-0.5">{gradeConfig.label}</span>
          </>
        ) : (
          <>
            {/* Slate, and no letter. The grade is as fabricable as the number — F's label
                is "Critical" — so the letter is withheld with it rather than left as the
                one surviving verdict. */}
            <span className="text-4xl font-bold text-slate-300">{NOT_MEASURED}</span>
            <span className="text-[10px] text-slate-500 mt-1 text-center leading-tight px-2">
              No dimension scored
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Single dimension bar. THREE states, because two could not tell the truth about this
 * account.
 *
 * WHAT WAS WRONG, AND HOW IT WAS MEASURED
 * ---------------------------------------
 * This component took `score` and `weight` and NOT `live`, and the call site in the main
 * card dropped `dim.live` entirely — so the component could not have gated on provenance
 * even if it had wanted to. Measured against the reference account (the per-dimension
 * figures are recorded verbatim in `govern_posture_score_service.py:320-325`):
 *
 *   policy_coverage     100.0  live=false  source="harness-policy,aidlc"
 *   detection_breadth   100.0  live=false  source="mock"
 *
 * Both rendered as an EMERALD FULL-WIDTH BAR reading **100** — the strongest all-clear
 * this card can draw — for two dimensions the backend deliberately excludes from the
 * overall score (`scored: false`). One of them names its source as the literal string
 * "mock". The card-level badge said nothing about either row, because it is one badge for
 * six dimensions.
 *
 * So the third state is `score != null && !live`: the number survives (the backend
 * publishes it on purpose), the COLOUR does not. An unverified figure in emerald is the
 * same assertion as a Live badge over it, made by other means.
 */
function DimensionBar({
  dimension,
  score,
  weight,
  live,
  source,
  note,
  unscoredReason,
}: {
  dimension: PostureDimension;
  /** null when the dimension produced no score — rendered as "not scored", never as 0. */
  score: number | null;
  weight: number;
  /** THIS dimension's own `live`, not the card's. Required: a default would be a claim. */
  live: boolean;
  /** This dimension's own source, named in the unverified tooltip. */
  source: string;
  note?: string | null;
  /** Why score is null. Set whenever score is null; see unscoredTooltip. */
  unscoredReason?: UnscoredReason | null;
}) {
  const config = DIMENSION_CONFIG[dimension];
  // `=== undefined` as well as `=== null`, matching `dimensionWasMeasured`. The wire type
  // says `number | null`, but the frontend bundle is built on the host while the backend
  // ships in its own image, so a field going absent is the normal case here — and without
  // this arm an absent score reaches `Math.round(undefined)` and renders the literal
  // string "NaN" in the slot where a measurement belongs.
  const unscored = score === null || score === undefined;
  // Produced a number, but off input nobody read from AWS. Not an absence, and not a
  // measurement either.
  const unverified = !unscored && live !== true;
  const measured = dimensionWasMeasured({ score, live });
  const percentage = unscored ? 0 : Math.min(100, Math.max(0, score as number));

  // Colour based on score, and ONLY for a measured one. An unscored dimension gets neutral
  // slate: a rose bar at 0 would read as a measured total failure, which is the opposite of
  // "we did not measure this". An UNVERIFIED dimension gets neutral slate for the mirror
  // reason: an emerald bar at 100 reads as a measured pass.
  let barColor = 'bg-slate-200';
  if (measured) {
    barColor = 'bg-emerald-500';
    if ((score as number) < 60) barColor = 'bg-rose-500';
    else if ((score as number) < 70) barColor = 'bg-orange-500';
    else if ((score as number) < 80) barColor = 'bg-amber-400';
  } else if (unverified) {
    barColor = 'bg-slate-300';
  }

  const tooltip = unscored
    ? unscoredTooltip(unscoredReason)
    : unverified
      ? unverifiedDimensionTooltip({ score, source, note })
      : undefined;

  return (
    <div className="flex items-center gap-2 text-xs">
      <Icon name={config.icon} className="w-4 h-4 text-slate-400 flex-shrink-0" />
      <span className="w-16 truncate text-slate-600" title={config.label}>
        {config.label}
      </span>
      <div
        className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden"
        title={tooltip}
      >
        <div
          className={`h-full ${barColor} transition-all duration-500`}
          style={{
            // An unscored dimension fills the track in slate to say "no reading here".
            // An unverified one keeps its real proportion — the number is honest about its
            // own input — but in slate, so the proportion is not read as a grade.
            width: unscored ? '100%' : `${percentage}%`,
            opacity: measured ? 1 : 0.5,
          }}
        />
      </div>
      {/* Same tooltip on the value, so hovering the placeholder explains it too. */}
      <span
        className={`w-10 text-right font-medium ${measured ? 'text-slate-600' : 'text-slate-400'}`}
        title={tooltip}
      >
        {unscored ? NOT_MEASURED : Math.round(score as number)}
      </span>
      {/* The provenance marker rides on the ROW. A card-level badge cannot say which of
          six dimensions it is talking about, which is how two seeded 100s wore the card's
          provenance for as long as they did. */}
      <span className="w-3 flex justify-center" title={tooltip}>
        {unverified && <Icon name="exclamation-triangle" className="w-3 h-3 text-amber-500" />}
      </span>
      <span className="w-8 text-right text-slate-400 text-[10px]">
        {Math.round(weight * 100)}%
      </span>
    </div>
  );
}

/**
 * Mini sparkline for history.
 *
 * Three states, kept distinct on purpose:
 *  - not measured  — the backend did not vouch for the series. Slate chip, no line.
 *  - measured but thin — a real series with fewer than two points. "Not enough history".
 *  - measured       — plot it.
 *
 * Collapsing the first two would say "not enough history" about a series that was never
 * measured at all, which prescribes the wrong fix: one is "wait for data", the other is
 * "the store answered live=false".
 */
function HistorySparkline({
  data,
  measured,
  basis,
}: {
  data: HistoryPoint[];
  measured: boolean;
  basis: string;
}) {
  const chartData = useMemo(() => {
    return data.slice(-30).map(entry => ({
      score: entry.score,
    }));
  }, [data]);

  if (!measured) {
    return (
      <div className="flex items-center justify-center h-12">
        <NotMeasuredChip title={basis} />
      </div>
    );
  }

  if (chartData.length < 2) {
    return (
      <div className="flex items-center justify-center h-12 text-xs text-slate-400" title={basis}>
        Not enough history
      </div>
    );
  }

  return (
    <ResponsiveContainer width="100%" height={48}>
      <LineChart data={chartData}>
        <YAxis domain={[0, 100]} hide />
        <Line
          type="monotone"
          dataKey="score"
          stroke="#3B82F6"
          strokeWidth={1.5}
          dot={false}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Recommendation card. */
function RecommendationCard({
  action,
  dimension,
  impact,
  effort,
  priority,
}: {
  action: string;
  dimension: PostureDimension;
  impact: number;
  effort: string;
  priority: number;
}) {
  const dimConfig = DIMENSION_CONFIG[dimension];

  const effortColor = {
    low: 'bg-emerald-100 text-emerald-700',
    medium: 'bg-amber-100 text-amber-700',
    high: 'bg-rose-100 text-rose-700',
  }[effort] || 'bg-slate-100 text-slate-700';

  return (
    <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 hover:border-blue-300 transition-colors">
      <div className="flex items-start gap-2">
        <div className="p-1.5 bg-white rounded border border-slate-200">
          <Icon name={dimConfig.icon} className="w-3.5 h-3.5 text-slate-500" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm text-slate-700 font-medium leading-tight">{action}</p>
          <div className="flex items-center gap-2 mt-1.5">
            <span className="text-[10px] font-medium text-emerald-600">
              +{impact.toFixed(1)} pts
            </span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${effortColor}`}>
              {effort}
            </span>
          </div>
        </div>
        <span className="text-[10px] text-slate-400 font-medium">#{priority}</span>
      </div>
    </div>
  );
}

/** Main Posture Score component. */
export default function GovernPostureScore() {
  const [scoreData, setScoreData] = useState<PostureScoreResponse | null>(null);
  const [recommendations, setRecommendations] = useState<PostureRecommendationsResponse | null>(null);
  const [history, setHistory] = useState<PostureHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const fetchData = async () => {
      try {
        setLoading(true);
        const [scoreResp, recsResp, histResp] = await Promise.all([
          governPostureScoreApi.score(),
          governPostureScoreApi.recommendations(),
          governPostureScoreApi.history(30),
        ]);

        if (!cancelled) {
          setScoreData(scoreResp);
          setRecommendations(recsResp);
          setHistory(histResp);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Failed to fetch posture score:', err);
          setError('Failed to load posture score');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    fetchData();
    return () => { cancelled = true; };
  }, []);

  if (loading) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6 animate-pulse">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-6 h-6 bg-slate-200 rounded" />
          <div className="h-5 w-48 bg-slate-200 rounded" />
        </div>
        <div className="flex flex-col md:flex-row gap-6">
          <div className="w-36 h-36 bg-slate-100 rounded-full mx-auto md:mx-0" />
          <div className="flex-1 space-y-3">
            {[1, 2, 3, 4, 5, 6].map(i => (
              <div key={i} className="h-4 bg-slate-100 rounded" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (error || !scoreData) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200/60 shadow-sm p-6">
        <div className="flex items-center gap-2 text-rose-600">
          <Icon name="exclamation-circle" className="w-5 h-5" />
          <span className="text-sm font-medium">{error || 'Unable to load posture score'}</span>
        </div>
      </div>
    );
  }

  // Both of the card's time-based elements are gated, and on DIFFERENT flags, because they
  // answer different questions off different payloads: the chip asks "did the backend
  // compute a direction" (score payload, `trend !== null`), the sparkline asks "did the
  // backend vouch for a series" (history payload, `history.live`). Only the second was
  // gated previously, so the card said "Stable" and "Not measured" about the same empty
  // store at the same time.
  const trendState = resolveTrendChip(scoreData);
  const historyState = resolveHistorySeries(history, 30);

  // Split the excluded dimensions the way the backend does. failed_dimensions is a subset
  // of unmeasured_dimensions; whatever remains reached its data source and found nothing.
  // The coverage tooltip used to assert "These assessed no items" for the whole union,
  // which is the wrong fact for the failed half and prescribes the wrong fix: a raised
  // calculation is a broken integration, an empty one is a governance gap.
  const failedDimensions = scoreData.failed_dimensions ?? [];
  const nothingAssessedDimensions = scoreData.unmeasured_dimensions.filter(
    d => !failedDimensions.includes(d),
  );
  const coverageTooltip = [
    failedDimensions.length > 0
      && `Failed to compute (nothing verified, broken integration to fix): `
        + `${failedDimensions.map(dimensionLabel).join(', ')}.`,
    nothingAssessedDimensions.length > 0
      && `Assessed no items (measured empty result, governance gap to close): `
        + `${nothingAssessedDimensions.map(dimensionLabel).join(', ')}.`,
    scoreData.unmeasured_dimensions.length > 0
      && 'Both kinds are excluded from the overall score rather than given a default value, '
        + 'and the score is renormalised over the remaining weight.',
  ].filter(Boolean).join(' ') || undefined;

  // THE HEADLINE GATE. See `overallScoreWasMeasured` for the service lines that make
  // `overall_score: 0.0` / Grade F / "Critical" a schema placeholder rather than a finding.
  // The gate is deliberately NOT `scoreData.live` — that flag is `all_live` over all six
  // dimensions, so it would also suppress the legitimately partial 70.9 this account
  // genuinely measures over 30% of the weight.
  const headlineMeasured = overallScoreWasMeasured(scoreData);
  // The server's OWN reason, verbatim, not a paraphrase. On the `measured_weight <= 0`
  // branch the service always appends the "NOT A MEASUREMENT …" sentence
  // (`govern_posture_score_service.py:399-404`), so `note` is the actionable text; the
  // fallback exists only for a backend that stops sending one.
  const headlineReason = scoreData.note
    ?? 'No dimension produced a score from live data, so there is no overall score for this '
      + 'window. The response still carries 0.0 and grade F because its schema requires '
      + 'them; they are placeholders, not findings.';

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6">
      {/* Header */}
      <div className="flex items-center justify-between mb-5">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-blue-50 rounded-lg">
            <Icon name="shield-check" className="w-5 h-5 text-blue-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Governance Posture Score</h3>
            <p className="text-xs text-slate-500">Overall health of your AI fleet governance</p>
          </div>
        </div>
        {scoreData.live ? (
          <LiveDataBadge source={scoreData.source} />
        ) : (
          <MockDataBadge integration={scoreData.source} />
        )}
      </div>

      <div className="flex flex-col lg:flex-row gap-6">
        {/* Left: Gauge + Trend */}
        <div className="flex flex-col items-center lg:items-start gap-3">
          {/* NULLS, NOT THE PLACEHOLDERS. Handing the gauge `overall_score` on a full
              degrade drew a red 0 / F / "Critical" — an invented catastrophe — out of a
              payload whose own note disclaims exactly that. */}
          <ScoreGauge
            score={headlineMeasured ? scoreData.overall_score : null}
            grade={headlineMeasured ? scoreData.grade : null}
            unmeasuredTitle={headlineReason}
          />

          {/* The degrade arm's reason, ON THE SURFACE rather than only in the footer's
              10px right-aligned note line. When the headline is withheld, the sentence
              explaining why is the only content left in that slot, so it is not a
              footnote. */}
          {!headlineMeasured && (
            <div className="flex items-start gap-1.5 px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg max-w-[220px]">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span className="text-[10px] text-amber-800 leading-snug">
                No overall score for this window. {headlineReason}
              </span>
            </div>
          )}

          {/* Coverage sits with the grade, not buried in a note. The grade is a weighted mean
              over MEASURED dimensions only, so a D at 50% coverage is a different statement
              from a D at 100% — and previously the unmeasured half was filled with arbitrary
              midpoints, which is what made the difference invisible. */}
          {scoreData.measured_weight_pct < 100 && (
            <div
              className="flex items-start gap-1.5 px-3 py-1.5 bg-amber-50 border border-amber-200 rounded-lg max-w-[220px]"
              title={coverageTooltip}
            >
              <Icon name="information-circle" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span className="text-[10px] text-amber-800 leading-snug">
                Graded on {Math.round(scoreData.measured_weight_pct)}% of the model
                {scoreData.unmeasured_dimensions.length > 0 && (
                  <> — {scoreData.unmeasured_dimensions.length} dimension
                    {scoreData.unmeasured_dimensions.length === 1 ? '' : 's'} not scored</>
                )}
              </span>
            </div>
          )}

          {/* Trend indicator. "Stable" is a measurement claim, so it renders only when the
              backend computed a direction — see resolveTrendChip. */}
          <TrendChip state={trendState} />

          {/* Mini sparkline. The heading comes from the resolver rather than being the
              literal "30-day trend": once a real series is plotted, the span is whatever was
              actually recorded (the store is in-process and starts empty after a restart),
              and labelling four hours of points "30-day" is its own small untruth. */}
          <div className="w-full max-w-[160px]">
            <div className="text-[10px] text-slate-400 mb-1" title={historyState.basis}>
              {historyState.label}
            </div>
            <HistorySparkline
              data={historyState.series}
              measured={historyState.measured}
              basis={historyState.basis}
            />
            {/* THE STORAGE CAVEAT, ON THE SURFACE.
                `live` and `persisted` are separate claims and this card previously read
                only the first, so a real-but-ephemeral series rendered as a posture trend
                with nothing saying it dies with the process. Gated on the response's own
                `persisted` field, with a third arm for a backend that cannot say — because
                "cannot say" is not "stored". The chip is terse because the card is tight;
                the backend's own note is rendered verbatim in the footer below. */}
            {historyState.persistence === 'ephemeral' && (
              <div
                className="mt-1 inline-flex items-center gap-1 text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 cursor-help"
                title={historyState.backendNote ?? HISTORY_EPHEMERAL_FALLBACK_NOTE}
              >
                <Icon name="exclamation-triangle" className="w-2.5 h-2.5" />
                not persisted
              </div>
            )}
            {historyState.persistence === 'unstated' && (
              <div
                className="mt-1 inline-flex items-center gap-1 text-[9px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 cursor-help"
                title={historyState.backendNote ?? HISTORY_PERSISTENCE_UNSTATED_NOTE}
              >
                <Icon name="information-circle" className="w-2.5 h-2.5" />
                storage unstated
              </div>
            )}
          </div>
        </div>

        {/* Middle: Dimension bars */}
        <div className="flex-1 space-y-2.5">
          <div className="text-xs font-medium text-slate-500 mb-3">Dimension Breakdown</div>
          {/* `live` / `source` / `note` ARE PASSED NOW. They were dropped here, which is
              why the bar could not gate on provenance at all: two dimensions scoring 100.0
              off seeded input (`source="mock"` for one of them) drew emerald full-width
              bars under the card's single badge. See DimensionBar's docblock. */}
          {scoreData.dimensions.map(dim => (
            <DimensionBar
              key={dim.dimension}
              dimension={dim.dimension}
              score={dim.score}
              weight={dim.weight}
              live={dim.live}
              source={dim.source}
              note={dim.note}
              unscoredReason={dim.unscored_reason}
            />
          ))}
        </div>

        {/* Right: Top recommendations */}
        <div className="lg:w-72">
          <div className="text-xs font-medium text-slate-500 mb-3">Top Recommendations</div>
          <div className="space-y-2">
            {recommendations?.recommendations.slice(0, 3).map((rec, idx) => (
              <RecommendationCard
                key={idx}
                action={rec.action}
                dimension={rec.dimension}
                impact={rec.overall_impact}
                effort={rec.effort}
                priority={rec.priority}
              />
            ))}
            {/* THREE ARMS, AND THE GREEN ONE USED TO SWALLOW TWO OF THEM.
                `(!recommendations || length === 0)` rendered a green check and
                **"All looking good!"** — an explicit all-clear — while
                `PostureRecommendationsResponse.live` was read NOWHERE in this file. The
                service sets that flag to `posture.live`
                (`govern_posture_score_service.py:1639`, re-grepped 2026-11-20) off the very same
                `calculate_posture()` object, so on a degraded read an empty list published
                a clean bill of health for an estate nothing was assessed on. A green check
                is a verdict; it needs the read behind it as much as a number does.

                `recommendations.live` is literally `posture.live`, which is why
                `scoreData.note` is the honest reason here rather than a borrowed one — it
                is the SAME payload's note, not another read's. This response carries no
                `note` field of its own (see `PostureRecommendationsResponse` in
                api/client.ts), and that absence is stated rather than papered over. */}
            {!recommendations ? (
              <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 text-center">
                <NotMeasuredChip title="The recommendations read did not answer, so no action list and no all-clear are claimed." />
              </div>
            ) : recommendations.recommendations.length > 0 ? null : recommendations.live ? (
              <div className="p-3 bg-emerald-50 rounded-lg border border-emerald-200 text-center">
                <Icon name="check-circle" className="w-5 h-5 text-emerald-500 mx-auto mb-1" />
                <p className="text-xs text-emerald-700 font-medium">All looking good!</p>
              </div>
            ) : (
              <div className="p-3 bg-amber-50 rounded-lg border border-amber-200">
                <div className="flex items-start gap-1.5">
                  <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
                  <div className="text-[10px] text-amber-800 leading-snug">
                    <p className="font-semibold">
                      No recommendations, and no all-clear either.
                    </p>
                    <p className="mt-0.5">
                      This payload reports{' '}
                      <code className="bg-amber-100 px-1 rounded">live: false</code> from{' '}
                      {recommendations.source || 'an unreported source'}, so an empty list
                      means nothing was assessed — not that nothing needs doing.
                      {scoreData.note ? ` ${scoreData.note}` : ''}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Footer with calculation time and the backend's caveats.
          The note used to render only when cached_at was set, so on a fresh calculation the
          backend's own caveat list - which is where "N of 6 dimensions FAILED to compute"
          and the live-vs-seeded weight split are stated - never reached the screen at all.
          A note that reaches the payload and not the screen is the same defect as not
          sending one, so the note now renders on its own condition. */}
      {(scoreData.cached_at || scoreData.note) && (
        <div className="mt-4 pt-4 border-t border-slate-100 text-[10px] text-slate-400 text-right">
          Last calculated: {new Date(scoreData.calculated_at).toLocaleString()}
          {scoreData.note && ` | ${scoreData.note}`}
        </div>
      )}

      {/* The HISTORY payload's own note, verbatim, separate from the SCORE payload's note
          above. Two different reads with two different caveats: borrowing one payload's
          note for the other would be the same error as borrowing its `live` flag. This one
          explains that each worker process holds a different list and that the real span
          is the process uptime rather than the requested window — facts the sparkline
          cannot convey and that were previously discarded on arrival. */}
      {historyState.backendNote && (
        <div className="mt-2 flex items-start gap-2 text-[10px] text-slate-500 leading-relaxed">
          <Icon name="information-circle" className="w-3 h-3 mt-0.5 shrink-0 text-slate-400" />
          <span>
            <span className="font-medium text-slate-600">Posture history: </span>
            {historyState.backendNote}
          </span>
        </div>
      )}
    </div>
  );
}

/** Compact version for embedding in dashboards. */
export function PostureScoreCompact() {
  const [scoreData, setScoreData] = useState<PostureScoreResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    governPostureScoreApi.score()
      .then(data => { if (!cancelled) setScoreData(data); })
      .catch(err => console.error('Failed to fetch posture score:', err))
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  if (loading || !scoreData) {
    return (
      <div className="flex items-center gap-3 p-4 bg-slate-50 rounded-lg animate-pulse">
        <div className="w-12 h-12 bg-slate-200 rounded-full" />
        <div className="space-y-1">
          <div className="h-4 w-20 bg-slate-200 rounded" />
          <div className="h-3 w-16 bg-slate-200 rounded" />
        </div>
      </div>
    );
  }

  // SAME GATE AS THE FULL CARD, via the same exported function rather than a second copy.
  //
  // This variant read `live` NOWHERE AT ALL — not even for a badge — and it is the worse of
  // the two for it: the arc is `strokeDasharray={`${overall_score}, 100`}` in the grade
  // colour and the only text inside the ring is the grade letter, so a degraded read drew
  // a zero-length rose arc around a bare red **F** with no coverage figure and no
  // provenance anywhere on the component.
  //
  // NOT CURRENTLY MOUNTED (grep for `PostureScoreCompact` on 2026-11-20 finds only its own
  // definition), so this is not a live user-visible defect today. It is fixed rather than
  // left because it is EXPORTED: the next surface to mount it inherits the fabrication,
  // and "unmounted" is not a property that holds.
  const headlineMeasured = overallScoreWasMeasured(scoreData);
  const gradeConfig = headlineMeasured ? GRADE_CONFIG[scoreData.grade] : null;
  const headlineReason = scoreData.note
    ?? 'No dimension produced a score from live data, so overall_score and grade are the '
      + 'response schema\'s placeholders rather than findings.';
  // Same gate as the full card. This compact variant renders the trend as a bare icon with
  // no label, which makes the defect worse rather than smaller: a flat arrow and nothing
  // else is read as "measured, and holding steady", with no text to qualify it.
  const trendState = resolveTrendChip(scoreData);

  return (
    <div className="flex items-center gap-4 p-4 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60">
      {/* Mini gauge */}
      <div className="relative w-14 h-14" title={headlineMeasured ? undefined : headlineReason}>
        <svg className="w-full h-full transform -rotate-90" viewBox="0 0 36 36">
          <circle
            cx="18"
            cy="18"
            r="15.9"
            fill="none"
            stroke="#E2E8F0"
            strokeWidth="3"
          />
          {/* Withheld entirely when unmeasured — see above. A zero-length arc still
              carries the grade colour, which is the verdict by other means. */}
          {headlineMeasured && gradeConfig && (
            <circle
              cx="18"
              cy="18"
              r="15.9"
              fill="none"
              stroke={gradeConfig.color}
              strokeWidth="3"
              strokeLinecap="round"
              strokeDasharray={`${scoreData.overall_score}, 100`}
            />
          )}
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <span
            className={`text-lg font-bold ${headlineMeasured ? '' : 'text-slate-300'}`}
            style={headlineMeasured && gradeConfig ? { color: gradeConfig.color } : undefined}
          >
            {headlineMeasured ? scoreData.grade : NOT_MEASURED}
          </span>
        </div>
      </div>

      <div className="flex-1">
        <div className="flex items-center gap-2">
          <span
            className={`text-xl font-bold ${headlineMeasured ? 'text-slate-900' : 'text-slate-300'}`}
            title={headlineMeasured ? undefined : headlineReason}
          >
            {headlineMeasured ? Math.round(scoreData.overall_score) : NOT_MEASURED}
          </span>
          <span className="text-sm text-slate-500">/100</span>
          <span title={trendState.basis} className={trendState.measured ? undefined : 'cursor-help'}>
            <Icon name={trendState.icon} className={`w-4 h-4 ${trendState.color}`} />
          </span>
          {/* The provenance claim this component never made. `live` is `all_live`, so it is
              the right flag for a BADGE even though it is the wrong one for the headline
              gate — the badge describes the read, the gate describes the figure. */}
          {scoreData.live
            ? <LiveDataBadge live source={scoreData.source} />
            : <MockDataBadge integration={scoreData.source} />}
        </div>
        {/* Coverage qualifier. Without it this variant published a letter grade and a
            rounded score while reading NO coverage field at all - and the aggregate is
            now renormalised over only the dimensions scored from LIVE data, so on this
            estate it grades on 30% of the model. A bare "71 / Governance Posture" with a
            C beside it reads as a whole-estate assessment. The full card already carries
            this caveat; the compact one did not, which made it the more misleading of
            the two. */}
        <div className="text-xs text-slate-500">
          Governance Posture
          {scoreData.measured_weight_pct != null && scoreData.measured_weight_pct < 100 && (
            <span
              className="ml-1 text-amber-600 cursor-help"
              title={
                `Graded on ${scoreData.measured_weight_pct}% of the model by weight. `
                + `Dimensions scored from seeded rather than live input are excluded from the `
                + `score, not averaged in`
                + (scoreData.unverified_dimensions?.length
                    ? `: ${scoreData.unverified_dimensions.join(', ')}. `
                    : '. ')
                + `Open the full Governance Posture card for the per-dimension breakdown.`
              }
            >
              · {scoreData.measured_weight_pct}% graded
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
