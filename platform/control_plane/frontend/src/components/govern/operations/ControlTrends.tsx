/**
 * ControlTrends - Control effectiveness over time, for /govern/reports (tab "trends").
 *
 * THIS PAGE IS DELIBERATELY TWO HALVES, AND SAYS WHICH IS WHICH
 * =============================================================
 * Everything here used to be one block of generated data under a single MockDataBadge. The
 * top half is now measured; the bottom half still cannot be, and is labelled rather than
 * quietly wired.
 *
 * MEASURED (top) — `GET /govern/posture-score/score` + `GET /govern/posture-score/history`
 *   The six governance posture dimensions, with their real scores, weights, item counts,
 *   finding counts and PER-DIMENSION provenance; plus AVA's own recorded posture history.
 *
 * NOT MEASURED (bottom) — the quarterly control grid
 *   A posture dimension is NOT the same object as a "control" with an owner and a
 *   design-vs-operating effectiveness rating. No endpoint in this control plane produces
 *   that object, so the quarterly grid stays demo data behind a MockDataBadge. Fields with
 *   no backing source anywhere, verified against the live payloads:
 *
 *     owner, category                 — dimensions carry neither
 *     design vs operating split       — one score per dimension, not two
 *     testsPassed / testsFailed       — nearest real analogue is items_assessed /
 *                                       items_compliant, which is items, not test runs
 *     incidentsBlocked / Missed       — absent
 *     findingsOpen / findingsClosed   — findings[] exist but carry no open/closed lifecycle
 *     remediationDays                 — absent
 *     per-quarter cells               — the history store is IN-PROCESS; its span is the
 *                                       backend's uptime, never four quarters
 *     per-agent filtering             — dimensions are fleet-wide, not per-agent
 *
 * WHY THE QUARTERLY HALF WAS NOT "WIRED ANYWAY"
 * ---------------------------------------------
 * Mapping six fleet-wide dimensions onto twelve named controls across four quarters would
 * have required inventing eleven of the twelve columns. Dropping those columns and keeping
 * the demo grid clearly badged is the honest trade: a reader can tell exactly which numbers
 * AVA measured. Do not "complete" the live table by borrowing a seeded value for a missing
 * column — that is the defect this split exists to prevent.
 *
 * The demo generator uses a deterministic hash (`seededUnit`), never Math.random(), so the
 * badged half is render-stable across reloads and its derived deltas do not drift.
 */

import { useState, useEffect, useMemo } from 'react';
import {
  LineChart, Line, BarChart, Bar, AreaChart, Area, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, Legend, ComposedChart,
} from 'recharts';
import {
  governPostureScoreApi,
  type PostureScoreResponse,
  type PostureHistoryResponse,
  type PostureHistoryEntry,
  type PostureDimension,
  type DimensionScore,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
// The live gate is NOT reimplemented here. `resolveHistorySeries` is the single place that
// decides whether a posture history payload may be plotted (`history.live === true`
// literally, no truthiness coercion, and "live=false" kept distinct from "not enough history
// yet"). It is already covered by tests/test_posture_history_gating.test.ts, so importing it
// means this page inherits that coverage instead of forking a second gate that can drift.
// Same reasoning for the two SCORE gates: `overallScoreWasMeasured` and
// `dimensionWasMeasured` are defined once in GovernPostureScore.tsx and imported here.
// Three surfaces in this module render `overall_score` and they must not disagree about
// whether it is a finding; a second local copy of the predicate is how they would.
import {
  resolveHistorySeries,
  overallScoreWasMeasured,
  dimensionWasMeasured,
  unverifiedDimensionTooltip,
  HISTORY_EPHEMERAL_FALLBACK_NOTE,
  HISTORY_PERSISTENCE_UNSTATED_NOTE,
} from '../GovernPostureScore';
import Drawer from '../Drawer';

// ============================================================================
// Types
// ============================================================================

type EffectivenessRating = 'effective' | 'partially-effective' | 'ineffective' | 'not-tested';
type ControlCategory = 'platform' | 'policy' | 'guardrail' | 'custom';
type PeriodFilter = 'last-4q' | 'last-year' | 'all-time';

interface TrendDataPoint {
  period: string;
  controlId: string;
  designEffectiveness: EffectivenessRating;
  operatingEffectiveness: EffectivenessRating;
  testsPassed: number;
  testsFailed: number;
  incidentsBlocked: number;
  incidentsMissed: number;
  findingsOpen: number;
  findingsClosed: number;
  remediationDays: number;
  complianceScore: number;
}

interface Control {
  id: string;
  name: string;
  category: ControlCategory;
  owner: string;
}

interface Agent {
  id: string;
  name: string;
}

// ============================================================================
// Styling Constants
// ============================================================================

const EFFECTIVENESS_CONFIG: Record<EffectivenessRating, { bg: string; text: string; label: string; score: number; color: string }> = {
  'effective': { bg: 'bg-emerald-100', text: 'text-emerald-700', label: 'Effective', score: 3, color: '#10b981' },
  'partially-effective': { bg: 'bg-amber-100', text: 'text-amber-700', label: 'Partial', score: 2, color: '#f59e0b' },
  'ineffective': { bg: 'bg-rose-100', text: 'text-rose-700', label: 'Ineffective', score: 1, color: '#ef4444' },
  'not-tested': { bg: 'bg-slate-100', text: 'text-slate-500', label: 'Not Tested', score: 0, color: '#94a3b8' },
};

const CATEGORY_CONFIG: Record<ControlCategory, { bg: string; text: string; label: string }> = {
  platform: { bg: 'bg-indigo-100', text: 'text-indigo-700', label: 'Platform' },
  policy: { bg: 'bg-violet-100', text: 'text-violet-700', label: 'Policy' },
  guardrail: { bg: 'bg-cyan-100', text: 'text-cyan-700', label: 'Guardrail' },
  custom: { bg: 'bg-emerald-100', text: 'text-emerald-700', label: 'Custom' },
};

const tooltipStyle = {
  contentStyle: { backgroundColor: 'white', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '12px' },
  labelStyle: { color: '#64748b', marginBottom: '4px' },
};

// ============================================================================
// Measured half: governance posture dimensions
// ============================================================================

/** Stable render order, and the only dimensions this page will plot. */
const POSTURE_DIMENSIONS: PostureDimension[] = [
  'policy_coverage',
  'killswitch_ready',
  'audit_completeness',
  'incident_response',
  'validation_coverage',
  'detection_breadth',
];

/** Icon and line colour per dimension. Labels come from the payload, not from here. */
const DIMENSION_META: Record<PostureDimension, { icon: IconName; color: string }> = {
  policy_coverage: { icon: 'shield-check', color: '#3b82f6' },
  killswitch_ready: { icon: 'bolt', color: '#8b5cf6' },
  audit_completeness: { icon: 'clipboard-list', color: '#06b6d4' },
  incident_response: { icon: 'bell-alert', color: '#f59e0b' },
  validation_coverage: { icon: 'check-badge', color: '#10b981' },
  detection_breadth: { icon: 'magnifying-glass', color: '#ef4444' },
};

/** Text colour for a real 0-100 score. Null scores never reach this. */
function scoreTone(score: number): string {
  if (score >= 85) return 'text-emerald-600';
  if (score >= 65) return 'text-amber-600';
  return 'text-rose-600';
}

/**
 * Read one dimension's score out of a history entry.
 *
 * `PostureHistoryEntry.dimensions` is declared `Record<PostureDimension, number>` in the
 * shared client, but the backend genuinely sends `null` for any dimension that assessed
 * nothing — verified against the running service, where audit_completeness and
 * validation_coverage are both null in the recorded entry. The declared type is shared and
 * out of this file's scope to change, so the narrowing happens here: anything that is not a
 * finite number becomes an explicit null and is left off the chart rather than plotted as 0.
 */
function historyDimensionValue(
  entry: PostureHistoryEntry,
  dimension: PostureDimension,
): number | null {
  const raw = (entry.dimensions as Partial<Record<PostureDimension, number | null>> | undefined)
    ?.[dimension];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/** A chip for a dimension whose calculation RAISED — not the same fact as "not measured". */
function CalculationFailedChip({ title }: { title: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-600 border border-rose-200 cursor-help"
      title={title}
    >
      <Icon name="exclamation-triangle" className="w-2.5 h-2.5" />
      Read failed
    </span>
  );
}

/**
 * The score cell for one dimension. FOUR outcomes, kept distinct:
 *
 *  - a number, coloured  — measured AND live. The only state that earns a score colour.
 *  - a number, slate     — scored off input nobody read from AWS (`live: false`). The
 *                          backend publishes the figure with `scored: false` and excludes
 *                          it from the overall score, so the number is honest about its
 *                          input and must not wear a grade colour.
 *  - "Not measured"      — `nothing_assessed`: the backing store was reached and was empty.
 *                          A measured empty result. Never rendered as 0, because a 0 would
 *                          read as "this control failed" when nothing was tested.
 *  - "Read failed"       — `calculation_failed`: the calculation raised. Nothing was
 *                          verified, so nothing may be asserted.
 *
 * Collapsing the last two prescribes the wrong fix: one is a governance gap to close, the
 * other is a broken integration to repair.
 *
 * WHAT WAS WRONG WITH THE SECOND STATE, AND HOW IT WAS MEASURED
 * ------------------------------------------------------------
 * The second state did not exist: any non-null score went through `scoreTone()`, which
 * paints >= 85 emerald and < 65 rose. Measured against the reference account (figures
 * recorded verbatim at `govern_posture_score_service.py:320-325`), `policy_coverage` and
 * `detection_breadth` both report `100.0` with `live: false` — one of them naming its
 * source as the literal string **"mock"** — so this column rendered two EMERALD 100.0s
 * beside four live figures, which is the strongest pass signal the table can draw.
 *
 * The row's Provenance column already carried a per-row badge that degrades to Demo, and
 * that was not enough: a badge says where a figure came from, it does not stop emerald
 * from reading as a measured pass. Withholding the colour is the part that was missing.
 */
function DimensionScoreCell({ dim }: { dim: DimensionScore }) {
  if (dim.score === null || dim.score === undefined) {
    if (dim.unscored_reason === 'calculation_failed') {
      return (
        <CalculationFailedChip
          title={
            `${dim.label}: the backend's calculation for this dimension raised, so nothing `
            + `was verified and no effectiveness may be asserted. It is excluded from the `
            + `overall score. Source: ${dim.source}.`
            + (dim.note ? ` Backend note: ${dim.note}` : '')
          }
        />
      );
    }
    return (
      <NotMeasuredChip
        title={
          `${dim.label}: the backend reached ${dim.source} and it held no items to assess `
          + `(items_assessed = 0). This is a measured empty result, not a score of zero, and `
          + `it is excluded from both sides of the weighted mean.`
          + (dim.note ? ` Backend note: ${dim.note}` : '')
        }
      />
    );
  }

  // Scored, but off input nobody read from AWS. Slate, with the reason on hover and an
  // explicit sub-line so the state is legible without a hover.
  if (!dimensionWasMeasured(dim)) {
    return (
      <span className="inline-flex flex-col items-center cursor-help" title={unverifiedDimensionTooltip(dim)}>
        <span className="text-sm font-semibold text-slate-400">{dim.score.toFixed(1)}</span>
        <span className="text-[9px] font-medium uppercase tracking-wide text-amber-700">
          not live · excluded
        </span>
      </span>
    );
  }

  return (
    <span className={`text-sm font-semibold ${scoreTone(dim.score)}`} title={dim.note ?? undefined}>
      {dim.score.toFixed(1)}
    </span>
  );
}

/**
 * Overall posture, with the two caveats that qualify it rendered beside it rather than
 * underneath a green pill.
 *
 * The badge is gated on the payload's own `live`, which is currently FALSE even though four
 * of six dimensions read live AWS data — `partial_live` is the flag that says so. Passing
 * `live={score.live}` to LiveDataBadge makes it degrade to the Demo badge by itself, which is
 * the correct floor; `measured_weight_pct` and `live_weight_pct` then state exactly how much
 * of the grade is standing on measured and on live input. A B at 65% measured weight and 30%
 * live weight is a different statement from a B at 100%, and this card has to make that
 * difference visible.
 */
function PostureSummaryCard({ score }: { score: PostureScoreResponse }) {
  const failed = score.failed_dimensions ?? [];
  const unmeasured = score.unmeasured_dimensions ?? [];
  // unmeasured_dimensions is the UNION of three different situations, and they need
  // different words. `failed` raised. `unverified` DID produce a score but read seeded
  // input, so the aggregate excludes it rather than averaging it in. What is left
  // genuinely assessed nothing. Reporting the union as "assessed nothing" was wrong for
  // the two dimensions that scored 100.0 off a mock harness inventory.
  const unverified = score.unverified_dimensions ?? [];
  const nothingAssessed = unmeasured.filter(
    d => !failed.includes(d) && !unverified.includes(d),
  );

  // THE HEADLINE GATE.
  //
  // WHAT WAS WRONG: this tile rendered `overall_score.toFixed(1)` through `scoreTone()`
  // plus "Grade F · Critical", gated on nothing at all. When no dimension scores from live
  // data the service returns `overall_score = 0.0`
  // (`govern_posture_score_service.py:347-351`), `calculate_grade(0.0)` makes that an F
  // labelled **Critical**, and `scoreTone(0)` paints it `text-rose-600` — so a failed
  // estate-wide read published a red 0.0 / F / Critical. The service's own note for that
  // branch (:399-404) calls those values "placeholders required by the response schema,
  // not findings".
  //
  // An invented red alarm is exactly as wrong as an invented green all-clear, and on a
  // governance surface it is the more expensive of the two. The gate is
  // `measured_weight_pct > 0`, NOT `live` — see `overallScoreWasMeasured` for why gating
  // on `live` would also suppress this account's legitimately partial 70.9.
  const headlineMeasured = overallScoreWasMeasured(score);
  const headlineReason = score.note
    ?? 'No dimension produced a score from live data, so there is no overall score. The '
      + 'response still carries 0.0 and grade F because its schema requires them.';

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Governance Posture (current)</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Measured dimension scores from AVA&apos;s posture calculation
          </p>
        </div>
        <LiveDataBadge
          live={score.live}
          source={score.source}
          detail={`Live data from ${score.source}`}
        />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div
          className="text-center p-3 bg-slate-50 rounded-lg"
          title={headlineMeasured ? undefined : headlineReason}
        >
          <div className="text-[10px] text-slate-500 uppercase mb-1">Overall Score</div>
          {/* Number AND colour AND grade withheld together. Keeping any one of the three
              would publish the verdict by another route: a slate "0.0" still says zero, and
              a bare "Grade F" still says Critical. */}
          <div
            className={`text-2xl font-semibold ${
              headlineMeasured ? scoreTone(score.overall_score) : 'text-slate-300'
            }`}
          >
            {headlineMeasured ? score.overall_score.toFixed(1) : NOT_MEASURED}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {headlineMeasured
              ? <>Grade {score.grade} &middot; {score.grade_label}</>
              : 'no dimension scored from live data'}
          </div>
        </div>
        <div
          className="text-center p-3 bg-slate-50 rounded-lg cursor-help"
          title={
            'Share of total dimension weight that produced a score at all. The grade rests on '
            + 'this much of the model; the remainder assessed nothing and is excluded from both '
            + 'the numerator and the denominator.'
          }
        >
          <div className="text-[10px] text-slate-500 uppercase mb-1">Measured Weight</div>
          <div className="text-2xl font-semibold text-slate-900">
            {score.measured_weight_pct.toFixed(0)}%
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">of dimension weight</div>
        </div>
        <div
          className="text-center p-3 bg-slate-50 rounded-lg cursor-help"
          title={
            'Share of TOTAL weight that both produced a score and read live AWS data. Always '
            + 'less than or equal to measured weight; the gap is score computed from seeded or '
            + 'fallback inputs.'
          }
        >
          <div className="text-[10px] text-slate-500 uppercase mb-1">Live Weight</div>
          <div className="text-2xl font-semibold text-slate-900">
            {score.live_weight_pct === undefined || score.live_weight_pct === null
              ? '--'
              : `${score.live_weight_pct.toFixed(0)}%`}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">from live AWS reads</div>
        </div>
        <div
          className="text-center p-3 bg-slate-50 rounded-lg cursor-help"
          title={
            unmeasured.length
              ? `Excluded from the score: ${unmeasured.join(', ')}`
              : 'Every dimension produced a score.'
          }
        >
          <div className="text-[10px] text-slate-500 uppercase mb-1">Dimensions Scored</div>
          <div className="text-2xl font-semibold text-slate-900">
            {POSTURE_DIMENSIONS.length - unmeasured.length}
            <span className="text-sm text-slate-400">/{POSTURE_DIMENSIONS.length}</span>
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {[
              nothingAssessed.length ? `${nothingAssessed.length} assessed nothing` : null,
              unverified.length ? `${unverified.length} scored off seeded input` : null,
              failed.length ? `${failed.length} failed to compute` : null,
            ].filter(Boolean).join(' · ') || 'all dimensions scored from live data'}
          </div>
        </div>
      </div>

      {/* The degrade arm's reason, surfaced where the withheld figure was. The card already
          renders `score.note` at the bottom as an 11px grey paragraph; when the headline is
          gone that sentence stops being a footnote and becomes the answer, so it is also
          stated here. Verbatim from the server — it names which dimensions failed and which
          assessed nothing, which a paraphrase would lose. */}
      {!headlineMeasured && (
        <div className="mt-3 flex items-start gap-2 p-2.5 bg-amber-50 border border-amber-200 rounded-lg">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <p className="text-xs text-amber-900">
            <span className="font-medium">No overall score for this read:</span>{' '}
            {headlineReason}
          </p>
        </div>
      )}

      {failed.length > 0 && (
        <div className="mt-3 flex items-start gap-2 p-2.5 bg-rose-50 border border-rose-200 rounded-lg">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
          <p className="text-xs text-rose-700">
            <span className="font-medium">Broken integration, not a governance gap:</span>{' '}
            the calculation raised for {failed.join(', ')}. Nothing was verified for{' '}
            {failed.length === 1 ? 'that dimension' : 'those dimensions'}.
          </p>
        </div>
      )}

      {score.note && (
        <p className="mt-3 text-[11px] text-slate-500 leading-relaxed">{score.note}</p>
      )}
    </div>
  );
}

/**
 * Per-dimension effectiveness table — the real "control effectiveness" object this page can
 * actually show.
 *
 * Provenance is PER ROW, not per card. Measured against the running backend, two of the six
 * dimensions report `live: false` (policy_coverage reads partly from aidlc; detection_breadth
 * reports its source as literally "mock"), so a single card-level Live badge would have
 * claimed live provenance for seeded rows. Each row carries its own badge driven by
 * `dim.live`, which degrades to the Demo badge on its own.
 *
 * Owner, category, and the design-vs-operating split are absent from this table because they
 * are absent from the payload.
 */
function DimensionEffectivenessTable({ score }: { score: PostureScoreResponse }) {
  const rows = useMemo(() => {
    const byKey = new Map(score.dimensions.map(d => [d.dimension, d]));
    return POSTURE_DIMENSIONS
      .map(key => byKey.get(key))
      .filter((d): d is DimensionScore => d !== undefined);
  }, [score.dimensions]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Dimension Effectiveness</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Each row carries its own provenance &mdash; dimensions do not all read live AWS data
          </p>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="bg-slate-50/50">
              <th className="text-left py-2.5 px-3 font-medium text-slate-600 min-w-[200px]">
                Dimension
              </th>
              <th className="text-center py-2.5 px-3 font-medium text-slate-600">Score</th>
              <th className="text-center py-2.5 px-3 font-medium text-slate-600">Weight</th>
              <th
                className="text-center py-2.5 px-3 font-medium text-slate-600 cursor-help"
                title="Points this dimension contributes to the overall score before renormalisation."
              >
                Contribution
              </th>
              <th
                className="text-center py-2.5 px-3 font-medium text-slate-600 cursor-help"
                title="Items the backend assessed, and how many of them were compliant. These are items, not test runs."
              >
                Items Compliant
              </th>
              <th className="text-center py-2.5 px-3 font-medium text-slate-600">Findings</th>
              <th className="text-left py-2.5 px-3 font-medium text-slate-600">Provenance</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(dim => {
              const meta = DIMENSION_META[dim.dimension];
              return (
                <tr key={dim.dimension} className="border-t border-slate-100 hover:bg-slate-50/50">
                  <td className="py-2 px-3">
                    <div className="flex items-center gap-2">
                      <Icon name={meta.icon} className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span
                        className="font-medium text-slate-800 cursor-help"
                        title={dim.description}
                      >
                        {dim.label}
                      </span>
                    </div>
                  </td>
                  <td className="py-2 px-3 text-center">
                    <DimensionScoreCell dim={dim} />
                  </td>
                  <td className="py-2 px-3 text-center text-slate-600">
                    {(dim.weight * 100).toFixed(0)}%
                  </td>
                  <td className="py-2 px-3 text-center text-slate-600">
                    {dim.weighted_contribution === null || dim.weighted_contribution === undefined
                      ? <span className="text-slate-400" title="Excluded from the score.">--</span>
                      : dim.weighted_contribution.toFixed(2)}
                  </td>
                  {/* ITEMS COMPLIANT. The counts are real arithmetic over whatever the
                      dimension read — but for a `live: false` dimension that "whatever" is
                      a seeded inventory, and this cell carried no marker of any kind.
                      Measured: `detection_breadth` reports `items_assessed =
                      len(possible_sources)` / `items_compliant = active_sources` with
                      `live` passed straight through from a discovery call whose source is
                      the literal string "mock"
                      (`govern_posture_score_service.py:1411-1418`), and `policy_coverage`
                      counts a seeded harness inventory (:619-622). A reader scanning this
                      column under the header "Items Compliant" had nothing to tell those
                      rows apart from the four live ones.

                      The counts are kept — they are honest about their input and the
                      backend publishes them on purpose — and demoted to slate with the
                      source named on hover. Same treatment as the score cell, for the same
                      reason. */}
                  <td className="py-2 px-3 text-center text-slate-600">
                    {dim.items_assessed === 0 ? (
                      <span className="text-slate-400" title="Nothing was assessed.">--</span>
                    ) : dimensionWasMeasured(dim) ? (
                      `${dim.items_compliant}/${dim.items_assessed}`
                    ) : (
                      <span
                        className="text-slate-400 cursor-help"
                        title={
                          `${dim.items_compliant} of ${dim.items_assessed} items, counted from `
                          + `${dim.source || 'an unreported source'}, which did not report a live `
                          + `AWS read. These are items in THAT inventory, not a measurement of `
                          + `this estate.`
                        }
                      >
                        {dim.items_compliant}/{dim.items_assessed}
                      </span>
                    )}
                  </td>
                  <td className="py-2 px-3 text-center text-slate-600">
                    {dim.findings.length === 0 ? (
                      <span className="text-slate-400">0</span>
                    ) : (
                      <span
                        className="cursor-help font-medium text-slate-700"
                        title={dim.findings
                          .map(f => `${f.item} [${f.status}] ${f.impact >= 0 ? '+' : ''}${f.impact} pts`)
                          .join('\n')}
                      >
                        {dim.findings.length}
                      </span>
                    )}
                  </td>
                  <td className="py-2 px-3">
                    <LiveDataBadge
                      live={dim.live}
                      source={dim.source}
                      detail={`Live data from ${dim.source}`}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-100">
        <p className="text-[11px] text-slate-500">
          Owner, category, and a design-vs-operating effectiveness split are not shown because
          the posture payload does not carry them. Finding impact is in points of the parent
          dimension&apos;s 0-100 score, not a severity rating.
        </p>
      </div>
    </div>
  );
}

/**
 * AVA's own recorded posture history.
 *
 * FOUR states, because conflating any two of them misleads:
 *
 *  1. read failed        — the request rejected. Nothing is known. Distinct from a measured
 *                          zero and from an empty store.
 *  2. not measured       — the payload arrived but `live !== true`. `resolveHistorySeries`
 *                          owns this decision; its `basis` string is the explanation shown.
 *  3. measured, thin     — a real series with fewer than two points. Plotting one point as a
 *                          line would read as a flat trend, which is an assertion about
 *                          change that one sample cannot support, so the recorded value is
 *                          shown as a figure instead.
 *  4. measured           — plot it.
 *
 * The store is in-process and is appended to only when a posture calculation runs, so state 3
 * is the expected state shortly after a backend restart. That is not a reason to fall back to
 * generated data.
 */
function RecordedPostureTrend({
  history,
  readFailed,
  requestedDays,
}: {
  history: PostureHistoryResponse | null;
  readFailed: boolean;
  requestedDays: number;
}) {
  const historyState = resolveHistorySeries(history, requestedDays);

  // Projection only. The live/not-live decision above is delegated entirely to
  // resolveHistorySeries; what follows just reshapes the same entries into per-dimension
  // series, reusing its rules (drop unparseable timestamps, sort ascending) so the chart
  // cannot disagree with the gate about which points exist or what order they are in.
  const { rows, plottable } = useMemo(() => {
    if (!historyState.measured) return { rows: [], plottable: [] as PostureDimension[] };

    const ordered = (history?.entries ?? [])
      .filter(e => Number.isFinite(Date.parse(e.timestamp)))
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    const builtRows = ordered.map(entry => {
      const row: { label: string; overall: number } & Partial<Record<PostureDimension, number | null>> = {
        label: new Date(entry.timestamp).toLocaleString(undefined, {
          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        }),
        overall: entry.overall_score,
      };
      POSTURE_DIMENSIONS.forEach(d => { row[d] = historyDimensionValue(entry, d); });
      return row;
    });

    // A dimension with no recorded value in any entry gets no line, rather than a line
    // broken down to the axis.
    const withData = POSTURE_DIMENSIONS.filter(d =>
      ordered.some(e => historyDimensionValue(e, d) !== null));

    return { rows: builtRows, plottable: withData };
  }, [history, historyState.measured]);

  const header = (badge: React.ReactNode) => (
    <div className="flex flex-wrap items-start justify-between gap-2 mb-4">
      <div>
        <h3 className="text-sm font-semibold text-slate-900">
          Recorded Posture History
        </h3>
        <p className="text-xs text-slate-500 mt-0.5">{historyState.label}</p>
      </div>
      {badge}
    </div>
  );

  /**
   * THE BANNER THIS PANEL WAS MISSING.
   *
   * Without it the chart below reads as a durable governance trend. `live` and `persisted`
   * are separate claims — this endpoint returns `live: true, persisted: false`, i.e. real
   * calculations held in process memory — and the panel read only the first, so a series
   * that dies on restart, differs between worker processes, and spans the process uptime
   * rather than the requested window was plotted with nothing saying any of that.
   *
   * Gated on the response's OWN `persisted` field via `resolveHistorySeries`, quotes the
   * response's OWN `note` verbatim, and has a third arm for a backend that cannot say —
   * because "cannot say" is not "stored". The constants are fallbacks only.
   *
   * Deliberately rendered on the not-measured and thin arms too, not just the chart: a
   * reader looking at an empty or one-point panel most needs to know the store is
   * ephemeral, since that is usually WHY it is empty.
   */
  const persistenceNotice =
    historyState.persistence === 'ephemeral' ? (
      <div className="mb-4 flex items-start gap-3 p-3 rounded-xl bg-amber-50 border border-amber-200">
        <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-900">
            This history is not stored. It is real, but it is not a durable record.
          </div>
          <p className="text-[11px] text-amber-800 mt-1 leading-relaxed">
            {historyState.backendNote ?? HISTORY_EPHEMERAL_FALLBACK_NOTE}
          </p>
        </div>
      </div>
    ) : historyState.persistence === 'unstated' ? (
      <div className="mb-4 flex items-start gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
        <Icon name="information-circle" className="w-4 h-4 text-slate-500 mt-0.5 shrink-0" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-slate-700">
            The endpoint did not say whether this history is stored.
          </div>
          <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
            {historyState.backendNote ?? HISTORY_PERSISTENCE_UNSTATED_NOTE}
          </p>
        </div>
      </div>
    ) : historyState.backendNote ? (
      // `persisted: true` and still a note — render it. A durable store can still have
      // something to say (a partial backfill, a retention window), and discarding the note
      // because the storage answer was reassuring is how the original defect happened.
      <p className="mb-4 text-[11px] text-slate-500 leading-relaxed">{historyState.backendNote}</p>
    ) : null;

  // 1. Read failed.
  if (readFailed) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200/60 shadow-sm p-4">
        {header(
          <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-600 border border-rose-200">
            <Icon name="exclamation-triangle" className="w-2.5 h-2.5" />
            Read failed
          </span>,
        )}
        <div className="flex items-center justify-center h-40 text-center">
          <p className="text-xs text-rose-700 max-w-md">
            The posture history request failed, so nothing is known about the trend. This is not
            a measured zero and not an empty store &mdash; retry, or check the backend.
          </p>
        </div>
      </div>
    );
  }

  // 2. Not measured — the gate declined the series.
  if (!historyState.measured) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        {header(<NotMeasuredChip title={historyState.basis} />)}
        {persistenceNotice}
        <div className="flex items-center justify-center h-40 text-center">
          <p className="text-xs text-slate-500 max-w-lg leading-relaxed">{historyState.basis}</p>
        </div>
      </div>
    );
  }

  const badge = (
    <LiveDataBadge
      live
      source={history?.source ?? 'posture history store'}
      detail={historyState.basis}
    />
  );

  // 3. Measured, but too thin to draw a direction.
  if (rows.length < 2) {
    const only = rows[0];
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        {header(badge)}
        {persistenceNotice}
        <div className="flex flex-col items-center justify-center h-40 gap-2 text-center">
          <div className={`text-3xl font-semibold ${scoreTone(only.overall)}`}>
            {only.overall.toFixed(1)}
          </div>
          <div className="text-xs text-slate-500">{only.label}</div>
          {/* "the store is in-process" used to be asserted here as a client-side literal.
              It is now the backend's claim to make, carried by `persistenceNotice` above,
              so this copy explains only the thing the chart itself cannot: one sample is
              not a direction. */}
          <p className="text-[11px] text-slate-500 max-w-md leading-relaxed" title={historyState.basis}>
            One recorded posture calculation. This is a real measurement, but a direction needs
            at least two, so no trend is drawn &mdash; AVA records a point each time the score is
            calculated.
          </p>
        </div>
      </div>
    );
  }

  // 4. Measured, plottable.
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      {header(badge)}
      {persistenceNotice}
      <div className="h-72">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="label" tick={{ fontSize: 10 }} stroke="#94a3b8" />
            <YAxis domain={[0, 100]} tick={{ fontSize: 10 }} stroke="#94a3b8" />
            <Tooltip {...tooltipStyle} />
            <Legend wrapperStyle={{ fontSize: '11px' }} />
            <Line
              type="monotone"
              dataKey="overall"
              name="Overall"
              stroke="#0f172a"
              strokeWidth={3}
              dot={{ r: 3 }}
              connectNulls={false}
            />
            {plottable.map(dimension => (
              <Line
                key={dimension}
                type="monotone"
                dataKey={dimension}
                name={dimension.replace(/_/g, ' ')}
                stroke={DIMENSION_META[dimension].color}
                strokeWidth={1.5}
                dot={{ r: 2 }}
                connectNulls={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
      {plottable.length < POSTURE_DIMENSIONS.length && (
        <p className="mt-2 text-[11px] text-slate-500">
          {POSTURE_DIMENSIONS.length - plottable.length} dimension(s) recorded no score in this
          window and are not plotted.
        </p>
      )}
    </div>
  );
}

// ============================================================================
// Demo half: quarterly control grid (NO BACKING ENDPOINT — see file header)
// ============================================================================

// Trailing four quarters ending with the current quarter. Labels are derived
// from today's date so the demo data is never anchored to a stale year.
function buildQuarterLabels(): string[] {
  const now = new Date();
  const currentQuarter = Math.floor(now.getMonth() / 3); // 0-3
  const currentYear = now.getFullYear();
  const labels: string[] = [];
  for (let offset = 3; offset >= 0; offset--) {
    let q = currentQuarter - offset;
    let year = currentYear;
    while (q < 0) {
      q += 4;
      year -= 1;
    }
    labels.push(`Q${q + 1} ${year}`);
  }
  return labels;
}

const PERIODS = buildQuarterLabels();

const MOCK_CONTROLS: Control[] = [
  { id: 'ctrl-plat-001', name: 'Model Invocation Logging', category: 'platform', owner: 'Platform Team' },
  { id: 'ctrl-plat-002', name: 'IAM Role Boundary', category: 'platform', owner: 'Security Team' },
  { id: 'ctrl-plat-003', name: 'Network Isolation', category: 'platform', owner: 'Infrastructure Team' },
  { id: 'ctrl-plat-004', name: 'Secrets Management', category: 'platform', owner: 'Security Team' },
  { id: 'ctrl-pol-001', name: 'Human-in-the-Loop Decisions', category: 'policy', owner: 'Risk Management' },
  { id: 'ctrl-pol-002', name: 'Model Drift Detection', category: 'policy', owner: 'ML Ops Team' },
  { id: 'ctrl-pol-003', name: 'Data Retention Policy', category: 'policy', owner: 'Privacy Team' },
  { id: 'ctrl-gr-001', name: 'PII Detection and Masking', category: 'guardrail', owner: 'Privacy Team' },
  { id: 'ctrl-gr-002', name: 'Prompt Injection Defense', category: 'guardrail', owner: 'Security Team' },
  { id: 'ctrl-gr-003', name: 'Topic Restriction', category: 'guardrail', owner: 'Compliance Team' },
  { id: 'ctrl-gr-005', name: 'Output Grounding Validation', category: 'guardrail', owner: 'ML Ops Team' },
  { id: 'ctrl-cust-001', name: 'Claims Amount Threshold', category: 'custom', owner: 'Claims Operations' },
];

const MOCK_AGENTS: Agent[] = [
  { id: 'agent-001', name: 'Claims Processing Agent' },
  { id: 'agent-002', name: 'Customer Service Bot' },
  { id: 'agent-003', name: 'Fraud Detection Agent' },
  { id: 'agent-004', name: 'Document Summarizer' },
  { id: 'agent-005', name: 'Underwriting Assistant' },
];

// Deterministic pseudo-random value in [0, 1) from an integer seed. Using a
// stable hash (not Math.random) keeps the demo trend data identical across
// reloads, so derived figures like YoY deltas don't shift on every refresh.
function seededUnit(seed: number): number {
  const x = Math.sin(seed) * 10000;
  return x - Math.floor(x);
}

// Generate realistic trend data with improvement/degradation patterns
function generateTrendData(): TrendDataPoint[] {
  const data: TrendDataPoint[] = [];

  // Define improvement/degradation patterns for each control
  const patterns: Record<string, { improving: boolean; baseScore: number }> = {
    'ctrl-plat-001': { improving: true, baseScore: 85 },
    'ctrl-plat-002': { improving: true, baseScore: 88 },
    'ctrl-plat-003': { improving: true, baseScore: 90 },
    'ctrl-plat-004': { improving: true, baseScore: 92 },
    'ctrl-pol-001': { improving: true, baseScore: 75 },
    'ctrl-pol-002': { improving: false, baseScore: 78 }, // Degrading
    'ctrl-pol-003': { improving: true, baseScore: 82 },
    'ctrl-gr-001': { improving: true, baseScore: 95 },
    'ctrl-gr-002': { improving: true, baseScore: 88 },
    'ctrl-gr-003': { improving: false, baseScore: 72 }, // Degrading
    'ctrl-gr-005': { improving: true, baseScore: 55 }, // Improving from low
    'ctrl-cust-001': { improving: true, baseScore: 80 },
  };

  MOCK_CONTROLS.forEach((control, controlIdx) => {
    const pattern = patterns[control.id] || { improving: true, baseScore: 80 };

    PERIODS.forEach((period, quarterIdx) => {
      // Stable per-(control, quarter) seed; distinct salts give independent
      // deterministic values in place of the original Math.random() calls.
      const seedBase = controlIdx * 37 + quarterIdx * 101;
      const rand = (salt: number) => seededUnit(seedBase + salt);

      // Calculate score with trend
      const trendFactor = pattern.improving ? quarterIdx * 4 : -quarterIdx * 3;
      const baseScore = Math.min(100, Math.max(40, pattern.baseScore + trendFactor + (rand(1) - 0.5) * 10));
      const complianceScore = Math.round(baseScore);

      // Map score to effectiveness
      let designEff: EffectivenessRating;
      let operatingEff: EffectivenessRating;

      if (complianceScore >= 85) {
        designEff = 'effective';
        operatingEff = complianceScore >= 90 ? 'effective' : 'partially-effective';
      } else if (complianceScore >= 65) {
        designEff = 'partially-effective';
        operatingEff = complianceScore >= 75 ? 'partially-effective' : 'ineffective';
      } else {
        designEff = 'ineffective';
        operatingEff = 'ineffective';
      }

      // Generate test results based on score
      const totalTests = 10 + Math.floor(rand(2) * 10);
      const passRate = complianceScore / 100;
      const testsPassed = Math.round(totalTests * passRate);
      const testsFailed = totalTests - testsPassed;

      // Generate findings (inverse correlation with score)
      const findingsOpen = Math.max(0, Math.round((100 - complianceScore) / 10 + (rand(3) - 0.5) * 3));
      const findingsClosed = Math.max(0, Math.round(findingsOpen * (0.5 + rand(4) * 0.5)));

      // Incidents blocked/missed
      const incidentsBlocked = Math.round(5 + rand(5) * 10);
      const incidentsMissed = Math.max(0, Math.round((100 - complianceScore) / 20 * rand(6)));

      // Remediation days (lower is better, correlates with score)
      const remediationDays = Math.max(1, Math.round(30 - complianceScore / 4 + (rand(7) - 0.5) * 10));

      data.push({
        period,
        controlId: control.id,
        designEffectiveness: designEff,
        operatingEffectiveness: operatingEff,
        testsPassed,
        testsFailed,
        incidentsBlocked,
        incidentsMissed,
        findingsOpen,
        findingsClosed,
        remediationDays,
        complianceScore,
      });
    });
  });

  return data;
}

const MOCK_TREND_DATA = generateTrendData();

// ============================================================================
// Helper Components
// ============================================================================

function TrendIndicator({ currentValue, previousValue, inverse = false }: {
  currentValue: number;
  previousValue: number;
  inverse?: boolean;
}) {
  if (previousValue === 0) return null;

  const change = ((currentValue - previousValue) / previousValue) * 100;
  const isPositive = inverse ? change < 0 : change > 0;
  const absChange = Math.abs(change);

  if (absChange < 0.5) {
    return <span className="text-xs text-slate-400">--</span>;
  }

  return (
    <span className={`flex items-center gap-0.5 text-xs font-medium ${isPositive ? 'text-emerald-600' : 'text-rose-600'}`}>
      <Icon
        name={isPositive ? 'arrow-trending-up' : 'arrow-trending-down'}
        className="w-3.5 h-3.5"
      />
      {absChange.toFixed(1)}%
    </span>
  );
}

function EffectivenessCell({ rating }: { rating: EffectivenessRating }) {
  const config = EFFECTIVENESS_CONFIG[rating];
  return (
    <span className={`inline-flex items-center justify-center w-8 h-8 rounded-lg ${config.bg}`}>
      <Icon
        name={rating === 'effective' ? 'check' : rating === 'partially-effective' ? 'minus' : rating === 'ineffective' ? 'x-mark' : 'circle'}
        className={`w-4 h-4 ${config.text}`}
      />
    </span>
  );
}

// ============================================================================
// Chart Components
// ============================================================================

function ComplianceScoreChart({ data }: { data: TrendDataPoint[] }) {
  const chartData = useMemo(() => {
    const periods = PERIODS;

    return periods.map(period => {
      const periodData = data.filter(d => d.period === period);
      const avgScore = periodData.reduce((sum, d) => sum + d.complianceScore, 0) / periodData.length;

      return {
        period,
        avgScore: Math.round(avgScore * 10) / 10,
        minScore: Math.min(...periodData.map(d => d.complianceScore)),
        maxScore: Math.max(...periodData.map(d => d.complianceScore)),
      };
    });
  }, [data]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <h3 className="text-sm font-semibold text-slate-900 mb-4">Compliance Score Trend</h3>
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="period" tick={{ fontSize: 11 }} stroke="#94a3b8" />
            <YAxis domain={[0, 100]} tick={{ fontSize: 10 }} stroke="#94a3b8" />
            <Tooltip {...tooltipStyle} formatter={(value) => `${value}%`} />
            <Legend wrapperStyle={{ fontSize: '11px' }} />
            <Area
              type="monotone"
              dataKey="maxScore"
              name="Max"
              fill="#10b98120"
              stroke="transparent"
              fillOpacity={0.3}
            />
            <Area
              type="monotone"
              dataKey="minScore"
              name="Min"
              fill="#ffffff"
              stroke="transparent"
            />
            <Line
              type="monotone"
              dataKey="avgScore"
              name="Average Score"
              stroke="#3b82f6"
              strokeWidth={3}
              dot={{ fill: '#3b82f6', strokeWidth: 2 }}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function TestResultsChart({ data }: { data: TrendDataPoint[] }) {
  const chartData = useMemo(() => {
    const periods = PERIODS;

    return periods.map(period => {
      const periodData = data.filter(d => d.period === period);
      return {
        period,
        passed: periodData.reduce((sum, d) => sum + d.testsPassed, 0),
        failed: periodData.reduce((sum, d) => sum + d.testsFailed, 0),
      };
    });
  }, [data]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <h3 className="text-sm font-semibold text-slate-900 mb-4">Tests Passed vs Failed</h3>
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="period" tick={{ fontSize: 11 }} stroke="#94a3b8" />
            <YAxis tick={{ fontSize: 10 }} stroke="#94a3b8" />
            <Tooltip {...tooltipStyle} />
            <Legend wrapperStyle={{ fontSize: '11px' }} />
            <Area
              type="monotone"
              dataKey="passed"
              name="Tests Passed"
              stackId="1"
              fill="#10b981"
              stroke="#10b981"
              fillOpacity={0.8}
            />
            <Area
              type="monotone"
              dataKey="failed"
              name="Tests Failed"
              stackId="1"
              fill="#ef4444"
              stroke="#ef4444"
              fillOpacity={0.8}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function FindingsChart({ data }: { data: TrendDataPoint[] }) {
  const chartData = useMemo(() => {
    const periods = PERIODS;

    return periods.map(period => {
      const periodData = data.filter(d => d.period === period);
      return {
        period,
        open: periodData.reduce((sum, d) => sum + d.findingsOpen, 0),
        closed: periodData.reduce((sum, d) => sum + d.findingsClosed, 0),
      };
    });
  }, [data]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <h3 className="text-sm font-semibold text-slate-900 mb-4">Findings by Quarter</h3>
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="period" tick={{ fontSize: 11 }} stroke="#94a3b8" />
            <YAxis tick={{ fontSize: 10 }} stroke="#94a3b8" />
            <Tooltip {...tooltipStyle} />
            <Legend wrapperStyle={{ fontSize: '11px' }} />
            <Bar dataKey="open" name="Open Findings" stackId="a" fill="#f97316" radius={[0, 0, 0, 0]} />
            <Bar dataKey="closed" name="Closed Findings" stackId="a" fill="#10b981" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function EffectivenessComparisonChart({ data }: { data: TrendDataPoint[] }) {
  const chartData = useMemo(() => {
    const periods = PERIODS;

    return periods.map(period => {
      const periodData = data.filter(d => d.period === period);

      const designScore = periodData.reduce((sum, d) =>
        sum + EFFECTIVENESS_CONFIG[d.designEffectiveness].score, 0) / periodData.length;
      const operatingScore = periodData.reduce((sum, d) =>
        sum + EFFECTIVENESS_CONFIG[d.operatingEffectiveness].score, 0) / periodData.length;

      return {
        period,
        design: Math.round((designScore / 3) * 100),
        operating: Math.round((operatingScore / 3) * 100),
      };
    });
  }, [data]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <h3 className="text-sm font-semibold text-slate-900 mb-4">Design vs Operating Effectiveness</h3>
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="period" tick={{ fontSize: 11 }} stroke="#94a3b8" />
            <YAxis domain={[0, 100]} tick={{ fontSize: 10 }} stroke="#94a3b8" />
            <Tooltip {...tooltipStyle} formatter={(value) => `${value}%`} />
            <Legend wrapperStyle={{ fontSize: '11px' }} />
            <Line
              type="monotone"
              dataKey="design"
              name="Design Effectiveness"
              stroke="#8b5cf6"
              strokeWidth={2}
              dot={{ fill: '#8b5cf6' }}
            />
            <Line
              type="monotone"
              dataKey="operating"
              name="Operating Effectiveness"
              stroke="#06b6d4"
              strokeWidth={2}
              dot={{ fill: '#06b6d4' }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function EffectivenessHeatmap({
  data,
  controls,
  onCellClick,
}: {
  data: TrendDataPoint[];
  controls: Control[];
  onCellClick: (controlId: string, period: string) => void;
}) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100">
        <h3 className="text-sm font-semibold text-slate-900">Control Effectiveness Heatmap</h3>
        <p className="text-xs text-slate-500 mt-0.5">Click any cell to view period details</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="bg-slate-50/50">
              <th className="text-left py-2.5 px-3 font-medium text-slate-600 sticky left-0 bg-slate-50/50 min-w-[200px]">
                Control
              </th>
              <th className="text-center py-2.5 px-2 font-medium text-slate-600 min-w-[60px]">Cat</th>
              {PERIODS.map(period => (
                <th key={period} className="text-center py-2.5 px-3 font-medium text-slate-600 min-w-[80px]">
                  {period}
                </th>
              ))}
              <th className="text-center py-2.5 px-3 font-medium text-slate-600 min-w-[80px]">Trend</th>
            </tr>
          </thead>
          <tbody>
            {controls.map(control => {
              const controlData = data.filter(d => d.controlId === control.id);
              const catConfig = CATEGORY_CONFIG[control.category];

              const firstPeriod = controlData.find(d => d.period === PERIODS[0]);
              const lastPeriod = controlData.find(d => d.period === PERIODS[PERIODS.length - 1]);
              const scoreDiff = lastPeriod && firstPeriod
                ? lastPeriod.complianceScore - firstPeriod.complianceScore
                : 0;

              return (
                <tr key={control.id} className="border-t border-slate-100 hover:bg-slate-50/50">
                  <td className="py-2 px-3 sticky left-0 bg-white">
                    <div className="font-medium text-slate-800 truncate max-w-[200px]" title={control.name}>
                      {control.name}
                    </div>
                  </td>
                  <td className="py-2 px-2 text-center">
                    <span className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium ${catConfig.bg} ${catConfig.text}`}>
                      {catConfig.label.slice(0, 4)}
                    </span>
                  </td>
                  {PERIODS.map(period => {
                    const periodData = controlData.find(d => d.period === period);
                    if (!periodData) return <td key={period} className="py-2 px-3 text-center">-</td>;

                    return (
                      <td key={period} className="py-2 px-3 text-center">
                        <button
                          onClick={() => onCellClick(control.id, period)}
                          className="group relative"
                        >
                          <EffectivenessCell rating={periodData.operatingEffectiveness} />
                          <span className="absolute -top-8 left-1/2 -translate-x-1/2 bg-slate-900 text-white text-[10px] px-2 py-1 rounded opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap z-10">
                            Score: {periodData.complianceScore}%
                          </span>
                        </button>
                      </td>
                    );
                  })}
                  <td className="py-2 px-3 text-center">
                    <span className={`flex items-center justify-center gap-1 text-xs font-semibold ${
                      scoreDiff > 5 ? 'text-emerald-600' :
                      scoreDiff < -5 ? 'text-rose-600' :
                      'text-slate-400'
                    }`}>
                      {scoreDiff > 5 && <Icon name="arrow-trending-up" className="w-4 h-4" />}
                      {scoreDiff < -5 && <Icon name="arrow-trending-down" className="w-4 h-4" />}
                      {scoreDiff > 0 ? '+' : ''}{scoreDiff.toFixed(0)}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="px-4 py-3 bg-slate-50 border-t border-slate-100 flex items-center gap-4 text-xs">
        <span className="text-slate-500">Legend:</span>
        <span className="flex items-center gap-1">
          <span className="w-4 h-4 rounded bg-emerald-100 inline-flex items-center justify-center">
            <Icon name="check" className="w-2.5 h-2.5 text-emerald-700" />
          </span>
          Effective
        </span>
        <span className="flex items-center gap-1">
          <span className="w-4 h-4 rounded bg-amber-100 inline-flex items-center justify-center">
            <Icon name="minus" className="w-2.5 h-2.5 text-amber-700" />
          </span>
          Partial
        </span>
        <span className="flex items-center gap-1">
          <span className="w-4 h-4 rounded bg-rose-100 inline-flex items-center justify-center">
            <Icon name="x-mark" className="w-2.5 h-2.5 text-rose-700" />
          </span>
          Ineffective
        </span>
      </div>
    </div>
  );
}

// ============================================================================
// YoY Comparison Component
// ============================================================================

function YoYComparison({ data }: { data: TrendDataPoint[] }) {
  const stats = useMemo(() => {
    // Compare the earliest vs the latest quarter in the trailing window.
    const q1Data = data.filter(d => d.period === PERIODS[0]);
    const q4Data = data.filter(d => d.period === PERIODS[PERIODS.length - 1]);

    const avgScoreQ1 = q1Data.reduce((sum, d) => sum + d.complianceScore, 0) / q1Data.length;
    const avgScoreQ4 = q4Data.reduce((sum, d) => sum + d.complianceScore, 0) / q4Data.length;

    const testsPassedQ1 = q1Data.reduce((sum, d) => sum + d.testsPassed, 0);
    const testsPassedQ4 = q4Data.reduce((sum, d) => sum + d.testsPassed, 0);

    const testsFailedQ1 = q1Data.reduce((sum, d) => sum + d.testsFailed, 0);
    const testsFailedQ4 = q4Data.reduce((sum, d) => sum + d.testsFailed, 0);

    const findingsOpenQ1 = q1Data.reduce((sum, d) => sum + d.findingsOpen, 0);
    const findingsOpenQ4 = q4Data.reduce((sum, d) => sum + d.findingsOpen, 0);

    const avgRemediationQ1 = q1Data.reduce((sum, d) => sum + d.remediationDays, 0) / q1Data.length;
    const avgRemediationQ4 = q4Data.reduce((sum, d) => sum + d.remediationDays, 0) / q4Data.length;

    const effectiveCountQ1 = q1Data.filter(d => d.operatingEffectiveness === 'effective').length;
    const effectiveCountQ4 = q4Data.filter(d => d.operatingEffectiveness === 'effective').length;

    return {
      avgScore: { q1: avgScoreQ1, q4: avgScoreQ4 },
      testsPassed: { q1: testsPassedQ1, q4: testsPassedQ4 },
      testsFailed: { q1: testsFailedQ1, q4: testsFailedQ4 },
      findingsOpen: { q1: findingsOpenQ1, q4: findingsOpenQ4 },
      avgRemediation: { q1: avgRemediationQ1, q4: avgRemediationQ4 },
      effectiveCount: { q1: effectiveCountQ1, q4: effectiveCountQ4 },
    };
  }, [data]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <h3 className="text-sm font-semibold text-slate-900 mb-4">Period-over-Period Comparison ({PERIODS[0]} vs {PERIODS[PERIODS.length - 1]})</h3>
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        <div className="text-center p-3 bg-slate-50 rounded-lg">
          <div className="text-[10px] text-slate-500 uppercase mb-1">Avg Score</div>
          <div className="text-2xl font-semibold text-slate-900">{stats.avgScore.q4.toFixed(1)}%</div>
          <TrendIndicator currentValue={stats.avgScore.q4} previousValue={stats.avgScore.q1} />
        </div>
        <div className="text-center p-3 bg-slate-50 rounded-lg">
          <div className="text-[10px] text-slate-500 uppercase mb-1">Tests Passed</div>
          <div className="text-2xl font-semibold text-emerald-600">{stats.testsPassed.q4}</div>
          <TrendIndicator currentValue={stats.testsPassed.q4} previousValue={stats.testsPassed.q1} />
        </div>
        <div className="text-center p-3 bg-slate-50 rounded-lg">
          <div className="text-[10px] text-slate-500 uppercase mb-1">Tests Failed</div>
          <div className="text-2xl font-semibold text-rose-600">{stats.testsFailed.q4}</div>
          <TrendIndicator currentValue={stats.testsFailed.q4} previousValue={stats.testsFailed.q1} inverse />
        </div>
        <div className="text-center p-3 bg-slate-50 rounded-lg">
          <div className="text-[10px] text-slate-500 uppercase mb-1">Open Findings</div>
          <div className="text-2xl font-semibold text-amber-600">{stats.findingsOpen.q4}</div>
          <TrendIndicator currentValue={stats.findingsOpen.q4} previousValue={stats.findingsOpen.q1} inverse />
        </div>
        <div className="text-center p-3 bg-slate-50 rounded-lg">
          <div className="text-[10px] text-slate-500 uppercase mb-1">Remediation Days</div>
          <div className="text-2xl font-semibold text-blue-600">{stats.avgRemediation.q4.toFixed(0)}</div>
          <TrendIndicator currentValue={stats.avgRemediation.q4} previousValue={stats.avgRemediation.q1} inverse />
        </div>
        <div className="text-center p-3 bg-slate-50 rounded-lg">
          <div className="text-[10px] text-slate-500 uppercase mb-1">Effective Controls</div>
          <div className="text-2xl font-semibold text-emerald-600">{stats.effectiveCount.q4}</div>
          <TrendIndicator currentValue={stats.effectiveCount.q4} previousValue={stats.effectiveCount.q1} />
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Period Detail Drawer
// ============================================================================

function PeriodDetailDrawer({
  open,
  onClose,
  controlId,
  period,
  data,
  controls,
}: {
  open: boolean;
  onClose: () => void;
  controlId: string | null;
  period: string | null;
  data: TrendDataPoint[];
  controls: Control[];
}) {
  const control = controls.find(c => c.id === controlId);
  const periodData = data.find(d => d.controlId === controlId && d.period === period);

  if (!control || !periodData) return null;

  const catConfig = CATEGORY_CONFIG[control.category];
  const designConfig = EFFECTIVENESS_CONFIG[periodData.designEffectiveness];
  const operatingConfig = EFFECTIVENESS_CONFIG[periodData.operatingEffectiveness];

  return (
    <Drawer open={open} onClose={onClose} title={`${control.name} - ${period}`}>
      <div className="space-y-6">
        <div className="bg-slate-50 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-2">
            <span className={`px-2 py-0.5 rounded text-xs font-medium ${catConfig.bg} ${catConfig.text}`}>
              {catConfig.label}
            </span>
          </div>
          <div className="text-xs text-slate-500">Owner: {control.owner}</div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="text-[10px] text-slate-500 uppercase mb-2">Design Effectiveness</div>
            <span className={`px-3 py-1 rounded-lg text-sm font-medium ${designConfig.bg} ${designConfig.text}`}>
              {designConfig.label}
            </span>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="text-[10px] text-slate-500 uppercase mb-2">Operating Effectiveness</div>
            <span className={`px-3 py-1 rounded-lg text-sm font-medium ${operatingConfig.bg} ${operatingConfig.text}`}>
              {operatingConfig.label}
            </span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-[10px] text-slate-500 uppercase mb-2">Compliance Score</div>
          <div className="flex items-center gap-4">
            <span className="text-3xl font-bold text-slate-900">{periodData.complianceScore}%</span>
            <div className="flex-1 h-3 bg-slate-100 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full ${
                  periodData.complianceScore >= 85 ? 'bg-emerald-500' :
                  periodData.complianceScore >= 65 ? 'bg-amber-500' : 'bg-rose-500'
                }`}
                style={{ width: `${periodData.complianceScore}%` }}
              />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3">
            <div className="text-[10px] text-emerald-600 uppercase">Tests Passed</div>
            <div className="text-2xl font-bold text-emerald-700">{periodData.testsPassed}</div>
          </div>
          <div className="bg-rose-50 border border-rose-200 rounded-lg p-3">
            <div className="text-[10px] text-rose-600 uppercase">Tests Failed</div>
            <div className="text-2xl font-bold text-rose-700">{periodData.testsFailed}</div>
          </div>
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
            <div className="text-[10px] text-blue-600 uppercase">Incidents Blocked</div>
            <div className="text-2xl font-bold text-blue-700">{periodData.incidentsBlocked}</div>
          </div>
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
            <div className="text-[10px] text-amber-600 uppercase">Incidents Missed</div>
            <div className="text-2xl font-bold text-amber-700">{periodData.incidentsMissed}</div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-[10px] text-slate-500 uppercase mb-3">Findings Status</div>
          <div className="flex justify-between text-xs mb-1">
            <span className="text-orange-600">Open: {periodData.findingsOpen}</span>
            <span className="text-emerald-600">Closed: {periodData.findingsClosed}</span>
          </div>
          <div className="flex h-2 rounded-full overflow-hidden bg-slate-100">
            <div
              className="bg-orange-500"
              style={{ width: `${(periodData.findingsOpen / (periodData.findingsOpen + periodData.findingsClosed || 1)) * 100}%` }}
            />
            <div
              className="bg-emerald-500"
              style={{ width: `${(periodData.findingsClosed / (periodData.findingsOpen + periodData.findingsClosed || 1)) * 100}%` }}
            />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-[10px] text-slate-500 uppercase mb-2">Average Remediation Time</div>
          <div className="flex items-center gap-2">
            <span className="text-2xl font-bold text-slate-900">{periodData.remediationDays}</span>
            <span className="text-sm text-slate-500">days</span>
          </div>
        </div>
      </div>
    </Drawer>
  );
}

// ============================================================================
// Main Component
// ============================================================================

const HISTORY_DAYS = 30;

export default function ControlTrends() {
  // Period and agent filtering are not wired to the demo dataset, so both are
  // pinned and their controls are rendered disabled (see below) rather than
  // implying a filter that does nothing.
  const periodFilter: PeriodFilter = 'last-4q';
  const agentFilter = 'all';
  const [categoryFilter, setCategoryFilter] = useState<ControlCategory | 'all'>('all');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedCell, setSelectedCell] = useState<{ controlId: string; period: string } | null>(null);

  const [score, setScore] = useState<PostureScoreResponse | null>(null);
  const [history, setHistory] = useState<PostureHistoryResponse | null>(null);
  // Tracked separately, and settled separately below, so that one endpoint failing cannot
  // make the other look unmeasured. A shared error flag would have reported "not measured"
  // for a series that was never requested.
  const [scoreFailed, setScoreFailed] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      setLoading(true);
      // allSettled, not all: a rejected history read must not discard a good score payload.
      const [scoreResult, historyResult] = await Promise.allSettled([
        governPostureScoreApi.score(),
        governPostureScoreApi.history(HISTORY_DAYS),
      ]);

      if (cancelled) return;

      if (scoreResult.status === 'fulfilled') {
        setScore(scoreResult.value);
        setScoreFailed(false);
      } else {
        console.error('Failed to fetch posture score:', scoreResult.reason);
        setScore(null);
        setScoreFailed(true);
      }

      if (historyResult.status === 'fulfilled') {
        setHistory(historyResult.value);
        setHistoryFailed(false);
      } else {
        console.error('Failed to fetch posture history:', historyResult.reason);
        setHistory(null);
        setHistoryFailed(true);
      }

      setLoading(false);
    };

    load();
    return () => { cancelled = true; };
  }, []);

  const filteredData = useMemo(() => {
    let filtered = [...MOCK_TREND_DATA];

    if (categoryFilter !== 'all') {
      const controlIds = MOCK_CONTROLS
        .filter(c => c.category === categoryFilter)
        .map(c => c.id);
      filtered = filtered.filter(d => controlIds.includes(d.controlId));
    }

    return filtered;
  }, [categoryFilter]);

  const filteredControls = useMemo(() => {
    if (categoryFilter === 'all') return MOCK_CONTROLS;
    return MOCK_CONTROLS.filter(c => c.category === categoryFilter);
  }, [categoryFilter]);

  const handleCellClick = (controlId: string, period: string) => {
    setSelectedCell({ controlId, period });
    setDrawerOpen(true);
  };

  return (
    <div className="space-y-6">
      {/* ---------------------------------------------------------------- */}
      {/* Measured half */}
      {/* ---------------------------------------------------------------- */}
      <section className="space-y-6">
        {loading ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6 animate-pulse">
            <div className="h-5 w-56 bg-slate-200 rounded mb-4" />
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {[1, 2, 3, 4].map(i => <div key={i} className="h-20 bg-slate-100 rounded-lg" />)}
            </div>
          </div>
        ) : scoreFailed || !score ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200/60 shadow-sm p-4">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-circle" className="w-5 h-5 text-rose-500 shrink-0" />
              <div>
                <p className="text-sm font-medium text-rose-700">
                  Unable to read the governance posture score
                </p>
                <p className="text-xs text-rose-600 mt-0.5">
                  The request failed, so no dimension effectiveness can be shown. This is a
                  failed read, not a measured zero.
                </p>
              </div>
            </div>
          </div>
        ) : (
          <>
            <PostureSummaryCard score={score} />
            <DimensionEffectivenessTable score={score} />
          </>
        )}

        {loading ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6 animate-pulse">
            <div className="h-5 w-48 bg-slate-200 rounded mb-4" />
            <div className="h-56 bg-slate-100 rounded" />
          </div>
        ) : (
          <RecordedPostureTrend
            history={history}
            readFailed={historyFailed}
            requestedDays={HISTORY_DAYS}
          />
        )}
      </section>

      {/* ---------------------------------------------------------------- */}
      {/* Demo half — no backing endpoint. See the file header for the      */}
      {/* field-by-field reason each column cannot be measured today.      */}
      {/* ---------------------------------------------------------------- */}
      <div className="flex items-start gap-2 p-3 bg-amber-50 border border-amber-200 rounded-xl">
        <Icon name="information-circle" className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
        <p className="text-xs text-amber-800 leading-relaxed">
          <span className="font-semibold">Everything below this line is demo data.</span>{' '}
          The quarterly grid models named controls with an owner and a design-vs-operating
          effectiveness rating &mdash; a different object from the posture dimensions above.
          No endpoint in this control plane produces it, so control owner, category, the
          design/operating split, test pass-fail counts, incidents blocked or missed, finding
          open-close lifecycle and remediation days are all illustrative. The posture history
          store is in-process, so a four-quarter axis is not available from it either.
        </p>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <MockDataBadge integration="Named controls with owner, design/operating effectiveness and quarterly test results — no GRC system is connected" />

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <div
              className="flex rounded-lg overflow-hidden border border-slate-200 opacity-60"
              title="Period filtering is not available in this demo view"
            >
              {[
                { value: 'last-4q', label: 'Last 4Q' },
                { value: 'last-year', label: 'Last Year' },
                { value: 'all-time', label: 'All Time' },
              ].map(option => (
                <button
                  key={option.value}
                  type="button"
                  disabled
                  className={`px-3 py-1.5 text-xs font-medium cursor-not-allowed ${
                    periodFilter === option.value
                      ? 'bg-slate-400 text-white'
                      : 'bg-white text-slate-400'
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <span className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Demo</span>
          </div>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as ControlCategory | 'all')}
            className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
          >
            <option value="all">All Categories</option>
            <option value="platform">Platform</option>
            <option value="policy">Policy</option>
            <option value="guardrail">Guardrail</option>
            <option value="custom">Custom</option>
          </select>

          <div className="flex items-center gap-1.5">
            <select
              value={agentFilter}
              disabled
              title="Agent filtering is not available in this demo view"
              className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50 text-slate-400 cursor-not-allowed"
            >
              <option value="all">All Agents</option>
              {MOCK_AGENTS.map(agent => (
                <option key={agent.id} value={agent.id}>{agent.name}</option>
              ))}
            </select>
            <span className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Demo</span>
          </div>
        </div>
      </div>

      <YoYComparison data={filteredData} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <ComplianceScoreChart data={filteredData} />
        <TestResultsChart data={filteredData} />
        <FindingsChart data={filteredData} />
        <EffectivenessComparisonChart data={filteredData} />
      </div>

      <EffectivenessHeatmap
        data={filteredData}
        controls={filteredControls}
        onCellClick={handleCellClick}
      />

      <PeriodDetailDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        controlId={selectedCell?.controlId || null}
        period={selectedCell?.period || null}
        data={MOCK_TREND_DATA}
        controls={MOCK_CONTROLS}
      />
    </div>
  );
}
