/**
 * ModelDriftPanel — evaluation drift and the re-evaluation queue.
 *
 * Reads `GET /api/v1/govern/model-drift`, which had ZERO consumers before this file.
 *
 * THE PREREQUISITE IS THE FINDING, AND THE LAYOUT SAYS SO. Drift needs two scored runs of
 * the SAME model on the SAME metric set. Measured on this account 2026-11-02 via curl
 * against the live endpoint: 139 (model, metric-set) series over 134 models, and
 * `drift_measured` is **0** — 27 series hold exactly ONE observation, 3 hold two or more
 * that cannot be compared (two for sample mismatch at 50-vs-596 records, one created
 * 0.0002h apart — UNDER A SECOND, a parallel A/B rather than change over time), and 109
 * models have never been evaluated at all. So drift is unknown for essentially the whole
 * estate, and the two regression counts are NULL, not zero.
 *
 * "NO BASELINE YET" AND "MEASURED, UNCHANGED" MUST NOT LOOK ALIKE, which is the single
 * thing this surface has to get right. A 0.0 under a Live badge for a model nobody
 * re-checked says "stable" about something never re-evaluated, it is indistinguishable
 * from a genuine reassuring result, and on an inverted metric a fabricated 0 is the BEST
 * possible value — the most flattering available lie. So a series below two observations
 * renders NO NUMBER AT ALL: amber, dashed, and in words. Only a judgeable comparison gets
 * a signed delta, and an undecidable one gets its arithmetic with its verdict visibly
 * withheld. All of that lives in modelDriftDerive, where it is value-assertable; `tsc`
 * cannot tell a null from a zero.
 *
 * STALENESS IS GIVEN EQUAL BILLING ON PURPOSE. It works with ONE job — days since the
 * last evaluation — so on this account it is the only one of the two with data, and it is
 * the number that says where re-evaluation is needed: 19 of the 25 models with any
 * evaluation history are past the 90-day horizon, and 3 models are serving traffic with
 * no evaluation at all (693 invocations on the largest).
 *
 * EVERY THRESHOLD IS POLICY, NOT MEASUREMENT (GOVERN_DRIFT_*), and the provenance string
 * is rendered verbatim rather than paraphrased.
 *
 * ── WHERE THE SENTENCES LIVE, AFTER THE 2026-11-09 PROSE PASS ────────────────────────────
 * This panel's "we cannot compute this" sentences are the BULK of what it renders on this
 * account, and they are the honest finding — so not one of them was deleted. They were
 * RELOCATED, which is safe precisely because `modelDriftDerive` owns them and is
 * value-gated by test_model_drift_derive:
 *
 *   `coverage.line`                  -> `title=` on the panel heading and on the judgeable
 *                                       chip beside it. Its counts still render as the four
 *                                       drift tiles, each with its denominator.
 *   `coverage.stalenessLine`         -> `title=` on the Staleness heading. Its
 *                                       non-reconciliation arm ALSO became a visible rose
 *                                       chip, which is strictly more visible than the tail
 *                                       of a long sentence it used to be.
 *   staleness-date-unknown sentence  -> `cursor-help` chip carrying the count.
 *   the drift prerequisite           -> `title=` on the Drift heading.
 *   the queue's urgency policy       -> `title=` on a "policy order" marker in its heading.
 *   the single-run caveat            -> `title=` on that section's heading. The per-card
 *                                       "unknown, not zero" line is UNCHANGED and still
 *                                       renders on every card, which is why the
 *                                       section-level copy of it was the duplicate.
 *   method + policy provenance + note -> ONE collapsed `<details>`, with the source name on
 *                                       the summary and the note's EXISTENCE announced there
 *                                       so a collapsed card cannot hide that one arrived.
 *
 * The two arms left as visible body copy are the failed-read card and the
 * no-comparable-series empty state. Each is the ENTIRE content of its container when it
 * renders, so there is nothing for it to qualify as a tooltip; both are `div`s rather than
 * paragraphs, the same exception `alarms/EolAlarmPlanPanel` makes for a `limitation` string
 * sitting above a write control.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  governModelDriftApi,
  type AwsDriftComparison,
  type AwsDriftThresholds,
  type AwsEvalObservation,
  type AwsModelDriftResponse,
  type AwsModelDriftRow,
} from '../../../api/client';
import { LiveDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import {
  DRIFT_KIND_CLASS,
  NOT_MEASURED,
  STALENESS_CLASS,
  STALENESS_LABEL,
  deltaTone,
  driftCoverage,
  driftDisplay,
  degradedReads,
  formatDelta,
  formatRegressionCount,
  policyLine,
  reEvaluationQueue,
  samplingView,
  seriesKey,
  spanText,
} from './modelDriftDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';
/** The house chip. A relocated sentence lands in the `title=` of one of these. */
const CHIP = 'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]';

function day(iso: string | null | undefined): string {
  if (!iso) return NOT_MEASURED;
  return iso.slice(0, 10);
}

/** A count with its denominator printed beside it, never alone. */
function BucketStat({
  value, denom, label, hint, tone = 'neutral',
}: {
  value: string | number;
  denom?: string;
  label: string;
  hint: string;
  tone?: 'neutral' | 'warn' | 'bad' | 'good' | 'unknown';
}) {
  const tones: Record<string, string> = {
    neutral: 'border-slate-200/60 bg-slate-50 text-slate-800',
    warn: 'border-amber-200/70 bg-amber-50 text-amber-800',
    bad: 'border-rose-200/70 bg-rose-50 text-rose-700',
    good: 'border-emerald-200/70 bg-emerald-50 text-emerald-700',
    unknown: 'border-slate-200/60 bg-slate-50 text-slate-500',
  };
  const numeric = typeof value === 'number';
  return (
    <div className={`rounded-lg border p-3 ${tones[tone]}`}>
      <div className={`tabular-nums ${numeric ? 'text-2xl font-semibold' : 'text-sm italic'}`}>
        {value}
        {denom && <span className="text-xs font-normal opacity-60"> / {denom}</span>}
      </div>
      <div className="text-[11px] font-medium mt-0.5">{label}</div>
      <div className="text-[10px] opacity-70 mt-1 leading-snug">{hint}</div>
    </div>
  );
}

function ObservationLine({ label, obs }: { label: string; obs: AwsEvalObservation }) {
  return (
    <div className="flex items-baseline gap-2 text-[11px]">
      <span className="text-slate-400 w-14 shrink-0">{label}</span>
      <span className="font-mono text-slate-700 truncate" title={obs.job_name}>{obs.job_name}</span>
      <span className="text-slate-400 shrink-0">{day(obs.created_at)}</span>
      <span className="text-slate-500 tabular-nums shrink-0">
        {obs.records_scored === null || obs.records_scored === undefined
          ? <span className="italic text-slate-400">records {NOT_MEASURED}</span>
          : `${obs.records_scored.toLocaleString()} records`}
      </span>
      <span className="text-slate-500 tabular-nums shrink-0">
        q {obs.quality_mean === null || obs.quality_mean === undefined
          ? <span className="italic text-slate-400">{NOT_MEASURED}</span>
          : obs.quality_mean.toFixed(4)}
      </span>
      <span className="text-slate-500 tabular-nums shrink-0">
        s {obs.safety_mean === null || obs.safety_mean === undefined
          ? <span className="italic text-slate-400">{NOT_MEASURED}</span>
          : obs.safety_mean.toFixed(4)}
      </span>
    </div>
  );
}

function DeltaChip({
  label, value, direction, judged,
}: {
  label: string;
  value: number | null;
  direction: 'higher_is_better' | 'lower_is_better';
  judged: boolean;
}) {
  const tone = deltaTone(value, direction);
  const cls =
    tone === 'unknown'
      ? 'bg-slate-50 text-slate-400 border-slate-200/60 italic'
      : !judged
        ? 'bg-slate-100 text-slate-600 border-slate-200/70'
        : tone === 'worse'
          ? 'bg-rose-50 text-rose-700 border-rose-200/70'
          : tone === 'better'
            ? 'bg-emerald-50 text-emerald-700 border-emerald-200/70'
            : 'bg-blue-50 text-blue-700 border-blue-200/70';
  return (
    <span className={`inline-flex items-baseline gap-1 rounded border px-1.5 py-0.5 text-[11px] tabular-nums ${cls}`}>
      <span className="opacity-70">{label}</span>
      <span className="font-semibold">{formatDelta(value)}</span>
      {!judged && value !== null && (
        <span className="text-[9px] not-italic opacity-70">· no verdict</span>
      )}
    </span>
  );
}

/** A series with >= 2 observations: the only place a delta may appear. */
function ComparisonCard({
  row, drift, thresholds,
}: {
  row: AwsModelDriftRow;
  drift: AwsDriftComparison;
  thresholds: AwsDriftThresholds;
}) {
  const view = driftDisplay(row);
  const sampling = samplingView(drift, thresholds);
  const moved = [...drift.per_metric]
    .filter((m) => m.delta !== null && m.delta !== undefined)
    .sort((a, b) => Math.abs(b.delta as number) - Math.abs(a.delta as number))
    .slice(0, 6);

  return (
    <div className={`rounded-lg border p-3 space-y-2 ${DRIFT_KIND_CLASS[view.kind]}`}>
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <div className="text-xs font-semibold text-slate-900">{row.display_name || row.model_id}</div>
          <div className="text-[10px] text-slate-500 font-mono">{row.model_id}</div>
        </div>
        <div className="text-right">
          <span className="text-[10px] px-1.5 py-0.5 rounded border bg-white/60">{view.label}</span>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {row.observation_count} runs · metric set{' '}
            <span className="font-mono">{row.metric_set_key ?? NOT_MEASURED}</span>
            {' '}({row.metric_names.length} metrics)
          </div>
        </div>
      </div>

      <div className="space-y-0.5 bg-white/60 rounded p-2">
        <ObservationLine label="Baseline" obs={drift.baseline} />
        <ObservationLine label="Latest" obs={drift.latest} />
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        <DeltaChip label="quality" value={view.qualityDelta} direction="higher_is_better" judged={view.verdictJudged} />
        <DeltaChip label="safety" value={view.safetyDelta} direction="lower_is_better" judged={view.verdictJudged} />
        {view.verdictJudged ? (
          <span className="text-[10px] text-slate-600">
            Judged against policy: quality{' '}
            {view.qualityRegressed === null ? 'not judged' : view.qualityRegressed ? 'REGRESSED' : 'within tolerance'}
            {', safety '}
            {view.safetyRegressed === null ? 'not judged' : view.safetyRegressed ? 'REGRESSED' : 'within tolerance'}.
          </span>
        ) : (
          <span className="text-[10px] text-slate-600 italic">
            Deltas are real subtraction; the regression verdicts are withheld because this
            pair is not comparable.
          </span>
        )}
      </div>

      <div className="grid sm:grid-cols-2 gap-1.5">
        <div className={`text-[10px] rounded px-2 py-1 border ${sampling.comparable ? 'bg-white/60 border-slate-200/60 text-slate-600' : 'bg-white/80 border-amber-300/70 text-amber-800'}`}>
          <span className="font-medium">Sample: </span>{sampling.text}
        </div>
        <div className={`text-[10px] rounded px-2 py-1 border ${drift.time_separated ? 'bg-white/60 border-slate-200/60 text-slate-600' : 'bg-white/80 border-amber-300/70 text-amber-800'}`}>
          <span className="font-medium">Separation: </span>{spanText(drift, thresholds)}
        </div>
      </div>

      {drift.scale_exceeds_unit && (
        <div className="text-[10px] text-slate-700 bg-white/70 border border-slate-300/70 rounded px-2 py-1">
          This metric set is not on a 0-1 scale (a mean exceeds 1.0), so these numbers are
          shown raw and must not be read as percentages.
        </div>
      )}

      {moved.length > 0 && (
        <details className="group">
          <summary className="text-[10px] text-slate-600 cursor-pointer select-none">
            Largest per-metric changes ({moved.length} of {drift.per_metric.length})
          </summary>
          <table className="w-full text-[10px] mt-1">
            <tbody>
              {moved.map((m) => (
                <tr key={m.metric} className="border-b border-slate-200/40 last:border-0">
                  <td className="py-0.5 pr-2 text-slate-700">{m.metric}</td>
                  <td className="py-0.5 pr-2 text-slate-400">
                    {m.direction === 'unknown' ? 'direction unknown' : m.direction === 'lower_is_better' ? 'lower better' : 'higher better'}
                  </td>
                  <td className="py-0.5 pr-2 text-right tabular-nums text-slate-500">
                    {m.baseline_mean === null || m.baseline_mean === undefined ? NOT_MEASURED : m.baseline_mean.toFixed(4)}
                    {' → '}
                    {m.latest_mean === null || m.latest_mean === undefined ? NOT_MEASURED : m.latest_mean.toFixed(4)}
                  </td>
                  <td className="py-0.5 text-right tabular-nums font-medium text-slate-700">
                    {formatDelta(m.delta)}
                  </td>
                  <td className="py-0.5 pl-2 text-slate-500">
                    {m.regressed === true ? 'regressed' : m.regressed === false ? 'ok' : 'not judged'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      {drift.caveats.length > 0 && (
        <ul className="space-y-0.5">
          {drift.caveats.map((c) => (
            <li key={c} className="text-[10px] text-slate-600 leading-snug">· {c}</li>
          ))}
        </ul>
      )}

      <div className="text-[9px] text-slate-400 italic">
        Policy applied: {drift.thresholds_applied}
      </div>
    </div>
  );
}

/**
 * A series with ONE observation. NO NUMBER APPEARS HERE.
 *
 * Amber and dashed so it cannot be mistaken at a glance for the blue, numeric
 * ComparisonCard above. The one run's own scores are shown — those ARE measured — but the
 * drift field says "No baseline yet" in words, never 0.0000.
 */
function NoBaselineCard({ row }: { row: AwsModelDriftRow }) {
  const view = driftDisplay(row);
  const only = row.observations[0];
  return (
    <div className="rounded-lg border border-dashed border-amber-300/80 bg-amber-50/60 p-2.5 space-y-1">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-slate-900 truncate">{row.display_name || row.model_id}</div>
          <div className="text-[10px] text-slate-500 font-mono truncate">{row.model_id}</div>
        </div>
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/80 text-amber-800 border border-amber-300/70 shrink-0">
          {view.qualityText}
        </span>
      </div>
      {only && <ObservationLine label="Only run" obs={only} />}
      <div className="text-[10px] text-amber-900/80 leading-snug">
        Drift is <strong>unknown</strong>, not zero — one point is not a trend. A second run
        of the same metric set is what would make it measurable.
      </div>
    </div>
  );
}

export default function ModelDriftPanel() {
  const [data, setData] = useState<AwsModelDriftResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [showAllQueue, setShowAllQueue] = useState(false);

  useEffect(() => {
    let active = true;
    governModelDriftApi
      .get()
      .then((d) => { if (active) { setData(d); setLoading(false); } })
      .catch(() => { if (active) { setFailed(true); setLoading(false); } });
    return () => { active = false; };
  }, []);

  const queue = useMemo(() => (data ? reEvaluationQueue(data.rows) : []), [data]);

  if (loading) {
    /**
     * THE SKELETON USED TO BE SILENT FOR UP TO 52 SECONDS.
     *
     * Measured by me 2026-11-17: a cold `GET /govern/model-drift` took **51.97s**. It
     * joins the evaluation leaderboard to the onboarding spine -- `ListEvaluationJobs`
     * plus a per-job `GetEvaluationJob` plus S3 score reads -- over 139 series and 135
     * models. (An audit reported 0.345s; that was a WARM figure quoted without its state,
     * and taking it at face value would have made this defect invisible.)
     *
     * Two pulsing grey rectangles for most of a minute is indistinguishable from a broken
     * panel, and a reader who leaves never sees the data. The read itself is NOT moved
     * behind a button: this panel is mounted only when the Drift sub-tab is selected, so
     * arriving here IS the explicit request -- the shell says exactly that at its mount
     * site -- and unlike the Cost Explorer and connector reads on sibling surfaces, this
     * one neither bills nor authenticates outbound. The defect was the silence, not the
     * trigger, so the fix is to say what is happening.
     */
    return (
      <div className={`${CARD} p-5`}>
        <div className="flex items-center gap-2 mb-2">
          <Icon name="chart-line" className="w-4 h-4 text-slate-400" />
          <h3 className="text-sm font-semibold text-slate-900">Evaluation drift and re-evaluation</h3>
        </div>
        <div className="text-[11px] text-slate-600 leading-relaxed max-w-2xl mb-3">
          {/* "the onboarding spine" was in this sentence and the jargon gate caught it --
              correctly: `spine` is an internal name for the model list, useful to whoever
              maintains the derive and meaningless to a reader waiting on a spinner. */}
          Reading the evaluation history of every model, and matching it against the model
          list. A cold read has taken up to ~52 seconds on this account. Nothing is wrong
          if it sits here; it is one request, not a hung page.
        </div>
        <div className="h-4 w-72 bg-slate-100 rounded animate-pulse" />
        <div className="h-28 mt-3 bg-slate-50 rounded animate-pulse" />
      </div>
    );
  }

  if (failed || !data || !data.live) {
    return (
      <div className={`${CARD} p-5`}>
        <div className="flex items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-900">Evaluation drift and re-evaluation</h3>
          <LiveDataBadge live={false} />
        </div>
        {/* The ENTIRE content of this card when it renders, so it has nothing to qualify
            as a tooltip and stays visible. A `div`, not a paragraph. */}
        <div className="text-xs text-slate-500">
          {data?.note ||
            'Could not read evaluation drift, so drift and staleness are UNKNOWN rather than clean. Nothing below is a measurement.'}
        </div>
      </div>
    );
  }

  const coverage = driftCoverage(data.totals);
  const degraded = degradedReads(data);
  const comparable = data.rows.filter(
    (r) => r.drift && (r.drift_status === 'measured' || r.drift_status === 'undecidable'),
  );
  const noBaseline = data.rows.filter((r) => r.drift_status === 'unknown_single_observation');
  const visibleQueue = showAllQueue ? queue : queue.slice(0, 12);

  return (
    <div className={`${CARD} p-5 space-y-5`}>
      {/* ---- header ---- */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          {/* `coverage.line` carries every numerator and denominator on this surface and
              used to print as three lines of body copy. The counts themselves still render
              as the four drift tiles below; the sentence qualifies them from here. */}
          <h3 className="text-sm font-semibold text-slate-900 cursor-help" title={coverage.line}>
            Evaluation drift and re-evaluation
          </h3>
          <LiveDataBadge source={data.source} />
          <span
            className={`${CHIP} cursor-help tabular-nums ${
              coverage.judgeable > 0
                ? 'bg-blue-50 text-blue-700 border-blue-200/70'
                : 'bg-amber-50 text-amber-800 border-amber-300/70'
            }`}
            title={coverage.line}
          >
            {coverage.judgeable} of {coverage.seriesTotal} series judgeable
          </span>
          {/* The non-reconciliation arm was the TAIL of `stalenessLine`, which is the least
              visible place a "do not trust these counts" statement could sit. */}
          {!coverage.bucketsReconcile && (
            <span
              className={`${CHIP} bg-rose-50 text-rose-700 border-rose-200/70 cursor-help`}
              title={coverage.stalenessLine}
            >
              counts do not reconcile
            </span>
          )}
        </div>
        <div className="text-[10px] text-slate-400 text-right shrink-0 max-w-[18rem]">
          <div className="font-medium text-slate-600">Policy: {policyLine(data.thresholds)}</div>
          <div className="italic mt-0.5 cursor-help" title={data.thresholds.provenance}>
            Policy, not a measurement.
          </div>
        </div>
      </div>

      {degraded.length > 0 && (
        <div className="rounded-lg border border-amber-200/70 bg-amber-50 p-3">
          <div className="flex items-center gap-1.5 mb-1">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600" />
            <span className="text-[11px] font-semibold text-amber-800">
              {degraded.length} read{degraded.length > 1 ? 's' : ''} did not answer
            </span>
          </div>
          <ul className="space-y-0.5">
            {degraded.map((d) => (
              <li key={d} className="text-[10px] text-amber-800 leading-snug">· {d}</li>
            ))}
          </ul>
        </div>
      )}

      {/* ---- the two halves, side by side and equally weighted ----
          Staleness is first because it is the half that HAS data here: it needs one job,
          drift needs two comparable ones and nothing on this account has them. */}
      <div className="grid lg:grid-cols-2 gap-4">
        <section>
          <div className="flex items-center gap-1.5 mb-2">
            <Icon name="clock" className="w-3.5 h-3.5 text-slate-500" />
            <h4
              className="text-xs font-semibold text-slate-800 cursor-help"
              title={coverage.stalenessLine}
            >
              Staleness — days since last evaluation
            </h4>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <BucketStat
              value={data.totals.models_stale}
              denom={String(coverage.modelsWithHistory)}
              label="Past horizon"
              hint={`Last evaluated more than ${data.thresholds.staleness_days}d ago (policy).`}
              tone="bad"
            />
            <BucketStat
              value={data.totals.models_never_evaluated}
              denom={String(coverage.modelsTotal)}
              label="Never evaluated"
              hint="No completed evaluation job at all. Needs a FIRST evaluation, not a re-evaluation."
              tone="warn"
            />
            <BucketStat
              value={data.totals.models_fresh}
              denom={String(coverage.modelsWithHistory)}
              label="Within horizon"
              hint={`Evaluated inside the ${data.thresholds.staleness_days}d policy window.`}
              tone="good"
            />
          </div>
          {data.totals.models_staleness_unknown > 0 && (
            <div className="mt-1">
              <span
                className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 italic cursor-help`}
                title={`${data.totals.models_staleness_unknown} model(s) hold evaluations with no readable date, so their staleness is ${NOT_MEASURED} — not zero days.`}
              >
                {data.totals.models_staleness_unknown} with no readable date
              </span>
            </div>
          )}
        </section>

        <section>
          <div className="flex items-center gap-1.5 mb-2">
            <Icon name="arrow-trending-down" className="w-3.5 h-3.5 text-slate-500" />
            {/* THE PREREQUISITE IS THE FINDING, and the four tiles below are what states
                it: each one renders its count against the series total. The sentence that
                says WHY lives here rather than above them. */}
            <h4
              className="text-xs font-semibold text-slate-800 cursor-help"
              title="Needs two scored runs of the same model on the same metric set. A series below that has UNKNOWN drift and is shown without a number."
            >
              Drift — change between two runs
            </h4>
          </div>
          <div className="grid grid-cols-4 gap-2">
            <BucketStat
              value={data.totals.drift_measured}
              denom={String(coverage.seriesTotal)}
              label="Judgeable"
              hint="Two comparable runs, far enough apart to be a trend."
              tone={data.totals.drift_measured > 0 ? 'neutral' : 'unknown'}
            />
            <BucketStat
              value={data.totals.drift_undecidable}
              denom={String(coverage.seriesTotal)}
              label="Cannot compare"
              hint="Two or more runs, rejected for sample mismatch or no time separation."
              tone="neutral"
            />
            <BucketStat
              value={data.totals.drift_single_observation}
              denom={String(coverage.seriesTotal)}
              label="No baseline yet"
              hint="Exactly one run. Drift unknown, NOT zero."
              tone="warn"
            />
            <BucketStat
              value={data.totals.drift_never_evaluated}
              denom={String(coverage.seriesTotal)}
              label="No evaluation"
              hint="No scored job exists for this model."
              tone="unknown"
            />
          </div>
          <div className="grid grid-cols-2 gap-2 mt-2">
            <BucketStat
              value={formatRegressionCount(data.totals.quality_regressions)}
              label="Quality regressions"
              hint={`Null, not 0: a 0 would be an all-clear issued over ${data.totals.drift_measured} judgeable series.`}
              tone="unknown"
            />
            <BucketStat
              value={formatRegressionCount(data.totals.safety_regressions)}
              label="Safety regressions"
              hint="Safety is inverted — a fabricated 0 here would be the best possible score."
              tone="unknown"
            />
          </div>
        </section>
      </div>

      {/* ---- the actionable list ---- */}
      {queue.length > 0 && (
        <section>
          <h4 className="text-xs font-semibold text-slate-800 mb-1.5">
            Re-evaluation queue
            <span className="font-normal text-slate-400"> · {queue.length} of {coverage.modelsTotal} models</span>
            {/* The ordering is POLICY and must stay sayable, but it is reference material:
                the rows below are the finding. Marked so a reader knows to ask. */}
            <span
              className="font-normal text-slate-400 cursor-help underline decoration-dotted"
              title="One row per model, most urgent first. Models serving traffic rank above idle ones, and a model never evaluated outranks any merely stale one — no amount of elapsed time is worse than never having measured at all. Urgency ordering is POLICY, not a measurement."
            >
              {' '}· policy order
            </span>
          </h4>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500 border-b border-slate-200/60">
                <th className="py-1 pr-2 font-medium">Model</th>
                <th className="py-1 pr-2 font-medium">Last evaluated</th>
                <th className="py-1 pr-2 font-medium">Status</th>
                <th className="py-1 pr-2 font-medium text-right">Invocations</th>
                <th className="py-1 pr-2 font-medium">Last job</th>
              </tr>
            </thead>
            <tbody>
              {visibleQueue.map((e) => (
                <tr key={e.model_id} className="border-b border-slate-100 last:border-0">
                  <td className="py-1.5 pr-2">
                    <div className="text-slate-800">{e.display_name}</div>
                    <div className="text-[10px] text-slate-400 font-mono">{e.model_id}</div>
                    {e.lifecycle === 'LEGACY' && (
                      <span className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200/60 rounded px-1">
                        LEGACY
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 pr-2 tabular-nums text-slate-600">
                    {e.days === null
                      ? <span className="italic text-slate-400">{e.daysText}</span>
                      : e.daysText}
                  </td>
                  <td className="py-1.5 pr-2">
                    <span className={`text-[10px] px-1.5 py-0.5 rounded border ${STALENESS_CLASS[e.kind]}`}>
                      {STALENESS_LABEL[e.kind]}
                    </span>
                  </td>
                  <td className="py-1.5 pr-2 text-right tabular-nums text-slate-600">
                    {e.invocations === null
                      ? <span className="italic text-slate-400 text-[11px]">{NOT_MEASURED}</span>
                      : e.invocations.toLocaleString()}
                    {e.servingTraffic && (
                      <span className="ml-1 text-[9px] text-blue-700 bg-blue-50 border border-blue-200/60 rounded px-1">
                        serving
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 pr-2 text-[10px] text-slate-500 font-mono truncate max-w-[14rem]">
                    {e.lastJob ?? <span className="italic font-sans">none</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {queue.length > visibleQueue.length && (
            <button
              type="button"
              onClick={() => setShowAllQueue(true)}
              className="text-[11px] text-blue-600 hover:text-blue-700 font-medium mt-1"
            >
              Show all {queue.length} models →
            </button>
          )}
        </section>
      )}

      {/* ---- series that HAVE two or more runs: the only numbers on this page ---- */}
      <section>
        <h4 className="text-xs font-semibold text-slate-800 mb-1">
          Series with more than one run
          <span className="font-normal text-slate-400">
            {' '}· {comparable.length} of {coverage.seriesTotal} series
          </span>
        </h4>
        {comparable.length === 0 ? (
          /* The ENTIRE content of this section when it renders, so it has nothing to
             qualify as a tooltip and stays visible. A `div`, not a paragraph. */
          <div className="text-[11px] text-slate-500 italic">
            No series on this account holds two scored runs of the same metric set, so there
            is no drift number anywhere below. That is the finding, not an empty state.
          </div>
        ) : (
          <div className="space-y-2">
            {comparable.map((r) => (
              <ComparisonCard
                key={seriesKey(r)}
                row={r}
                drift={r.drift as AwsDriftComparison}
                thresholds={data.thresholds}
              />
            ))}
          </div>
        )}
      </section>

      {/* ---- single-observation series: deliberately numberless ---- */}
      {noBaseline.length > 0 && (
        <section>
          {/* The section-level copy of this sentence was a DUPLICATE: every
              `NoBaselineCard` below renders "Drift is unknown, not zero — one point is not
              a trend" on its own face, unchanged. Only the 0.0 rationale moved here. */}
          <h4
            className="text-xs font-semibold text-slate-800 mb-1.5 cursor-help"
            title={'These carry real scores and no drift. A 0.0 here would say "stable" about something never re-checked, so none is shown.'}
          >
            Measured once — no baseline to drift from
            <span className="font-normal text-slate-400">
              {' '}· {noBaseline.length} of {coverage.seriesTotal} series
            </span>
          </h4>
          <div className="grid sm:grid-cols-2 gap-2">
            {noBaseline.slice(0, 8).map((r) => (
              <NoBaselineCard key={seriesKey(r)} row={r} />
            ))}
          </div>
          {noBaseline.length > 8 && (
            <div className="mt-1">
              <span
                className={`${CHIP} bg-slate-50 text-slate-500 border-slate-200/60 cursor-help`}
                title={`${noBaseline.length} series hold exactly one run. Only the first 8 are rendered as cards; the remaining ${noBaseline.length - 8} are not shown individually.`}
              >
                +{noBaseline.length - 8} more with a single run
              </span>
            </div>
          )}
        </section>
      )}

      {/* ---- provenance footer, collapsed ----
          Three paragraphs of method, policy provenance and read note. All three are
          load-bearing and none is a FINDING — a reader opens this panel to learn what is
          stale, not to read how the read was done. So: one `<details>`, with the source on
          the summary and the note's EXISTENCE announced there, because a collapsed card
          must not be able to hide that a note arrived at all. */}
      <details className="pt-2 border-t border-slate-200/60">
        <summary className="text-[10px] text-slate-500 cursor-pointer select-none">
          Method, policy provenance{data.note ? ' and a read note' : ''}
          <span className="text-slate-400">
            {' '}· <span className="font-mono">{data.source}</span> · click to expand
          </span>
        </summary>
        <div className="mt-1 space-y-1">
          <div className="text-[10px] text-slate-500 leading-snug">
            <span className="font-medium text-slate-600">Method: </span>
            evaluation scores read from completed Bedrock <span className="font-mono">ModelEvaluation</span>{' '}
            jobs and their S3 output via <span className="font-mono">{data.source}</span>; the model
            list from <span className="font-mono">{data.population_source || NOT_MEASURED}</span>.
            Series are keyed by (model, metric set) and never compared across sets — this account
            holds metric sets on two different scales. Staleness measured against{' '}
            {data.evaluated_at.slice(0, 19).replace('T', ' ')}Z.
          </div>
          <div className="text-[10px] text-slate-400 italic leading-snug">
            {data.thresholds.provenance}
          </div>
          {data.note && <div className="text-[10px] text-slate-400 leading-snug">{data.note}</div>}
        </div>
      </details>
    </div>
  );
}
