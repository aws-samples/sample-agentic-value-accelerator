/**
 * LiveModelEvalLeaderboard — the account's real completed Bedrock ModelEvaluation jobs,
 * ranked on their real S3-parsed scores.
 *
 * Reads `GET /api/v1/govern/evals/leaderboard`.
 *
 * THE ONE THING TO UNDERSTAND BEFORE EDITING THIS FILE: there is no overall rank, and
 * adding one would be a fabrication. Jobs are grouped by METRIC SET, because the account's
 * 28 completed jobs span four different sets across two metric families, and one of those
 * families is not on a 0-1 scale (`Robustness` measures 14-20). An earlier draft ranked
 * everything on a single mean and put a job at 6.688 above a job at 0.9969 — both numbers
 * real, the comparison meaningless. So:
 *
 *   - rank is `rank_in_group`, and two jobs in different groups can both be #1
 *   - a group with `scale_exceeds_unit` is NEVER rendered as a percentage
 *   - `quality_mean` / `safety_mean` of null means NOT MEASURED, never 0. For safety that
 *     matters twice over: 0 is the BEST value, so a null shown as 0 would read as flawless
 *   - an unscored job stays in the table under "not assessed" rather than being dropped,
 *     so the denominator the header publishes stays honest
 *
 * The lower-is-better metric set comes from the RESPONSE (`safety_metric_names`), not from
 * a local constant. `evalData.ts`'s `NEGATIVE_METRICS` is mock-derived and was missing
 * `Toxicity`, which only appears in the algorithmic family.
 *
 * ── HOW MUCH OF THIS SURFACE IS PROSE, and where the sentences went ───────────────────
 * REDUCED 2026-11-09 from 7 rendered paragraphs to 0, against the user's complaint that this
 * module had become wordy (recorded in src/tests/test_model_prose_density.test.ts). Nothing
 * was deleted — **shrink what you RENDER, never what the derive RETURNS** — and no derive was
 * touched, so every string this file shows is still pinned where it already was:
 *
 *   the group's metric names        -> a `div`. A list of data was never body copy.
 *   `data.note` + the lower-is-
 *   better convention              -> ONE collapsed `<details>` at the foot, with `data.source`
 *                                     on the summary and the note's EXISTENCE announced there,
 *                                     because a shut card must not be able to hide that a read
 *                                     note arrived at all.
 *   lower-is-better, again         -> also the Safety column header's `title=`, which is the
 *                                     element it actually qualifies, so the rule is reachable
 *                                     from the number it governs without opening the foot.
 *   "measured but not aggregated"  -> `title=` on a `cursor-help` label. The COUNT and the
 *                                     metric NAMES stay on screen; only the reason moved.
 *   "not clean, and not zero"      -> `title=` on the "Not assessed · n job(s)" heading, which
 *                                     already carried the finding and its count.
 *
 * TWO STAY RENDERED ON PURPOSE, as `div`s rather than paragraphs, and both for the reason
 * the prose gate's own docblock blesses: each is the ENTIRE content of its container when it
 * renders, so there is no element for a tooltip to qualify.
 *   · the failed-read arm. It is the degrade arm that stops an unreadable leaderboard
 *     reading as an empty one.
 *   · `scale_exceeds_unit`'s banner. It is the only thing stopping a `Robustness` mean of
 *     14-20 being read as a percentage, which is the defect this whole file was written
 *     against. A caveat you must hover to find is not a caveat.
 */

import { useEffect, useState } from 'react';
import {
  governEvalsApi,
  type AwsEvalLeaderboardResponse,
  type AwsLeaderboardEntry,
} from '../../../api/client';
import { LiveDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
// Honesty-critical derivations live in their own module so they can be VALUE-asserted;
// `tsc` cannot see the difference between a null and a zero here.
import {
  coverageLine,
  formatMean,
  groupAsPercent,
  groupMembers,
  meanColor,
  needsCrossSetWarning,
  unscoredEntries,
} from './modelEvalLeaderboardDerive';

const rankChip = (rank: number) =>
  rank === 1
    ? 'bg-emerald-100 text-emerald-700 font-semibold'
    : rank <= 3
      ? 'bg-blue-100 text-blue-700'
      : 'bg-slate-100 text-slate-600';

export default function LiveModelEvalLeaderboard() {
  const [data, setData] = useState<AwsEvalLeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    governEvalsApi
      .leaderboard(100)
      .then((d) => { if (active) { setData(d); setLoading(false); } })
      .catch(() => { if (active) { setFailed(true); setLoading(false); } });
    return () => { active = false; };
  }, []);

  if (loading) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="h-4 w-56 bg-slate-100 rounded animate-pulse" />
        <div className="h-24 mt-3 bg-slate-50 rounded animate-pulse" />
      </div>
    );
  }

  // A failed read is UNKNOWN, not an empty leaderboard. Say which.
  if (failed || !data || !data.live) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-900">Model evaluation leaderboard</h3>
          <LiveDataBadge live={false} />
        </div>
        {/* STAYS RENDERED, as a `div` rather than a paragraph. This is the entire content of
            the card when it renders, so there is no element for a tooltip to qualify — and it
            is the degrade arm that stops an unreadable leaderboard reading as an empty one. */}
        <div className="text-xs text-slate-500">
          {data?.note
            ? data.note
            : 'Could not read evaluation jobs, so cross-model scores are unknown rather than empty.'}
        </div>
      </div>
    );
  }

  const unscored = unscoredEntries(data);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-900">Model evaluation leaderboard</h3>
          <LiveDataBadge source={data.source} />
        </div>
        <div className="text-[11px] text-slate-500 text-right shrink-0">
          {coverageLine(data)}
        </div>
      </div>

      {needsCrossSetWarning(data) && (
        <div className="flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200/60 rounded-lg p-2.5 mb-3">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>
            These jobs measured <strong>{data.groups.length} different metric sets</strong>, so
            they are ranked within each set and not against each other. A model can be #1 in
            one set and unranked in another.
          </span>
        </div>
      )}

      <div className="space-y-5">
        {data.groups.map((group) => {
          const members = groupMembers(data, group.key);
          // Percentages only when every mean in the group is on a 0-1 scale.
          const asPercent = groupAsPercent(group);
          return (
            <div key={group.key}>
              <div className="flex items-baseline justify-between gap-3 mb-1">
                <h4 className="text-xs font-semibold text-slate-700">
                  {group.metric_names.length}-metric set
                  <span className="font-normal text-slate-400"> · {group.entry_count} job(s)</span>
                </h4>
                <span className="text-[10px] text-slate-400 shrink-0">
                  {group.records_uniform
                    ? `all graded over ${group.records_scored_modal} records`
                    : `record counts differ (most common: ${group.records_scored_modal})`}
                </span>
              </div>

              {/* The metric names this group measured — a list of data, never body copy. */}
              <div className="text-[10px] text-slate-400 mb-2 leading-relaxed">
                {group.metric_names.join(' · ')}
              </div>

              {/* STAYS RENDERED, as a `div`. It is the whole content of its banner and it is
                  the one thing stopping a 14-20 `Robustness` mean being read as a percentage,
                  so it cannot be a hover. Same treatment as drift/ModelDriftPanel.tsx's
                  identical not-a-0-1-scale banner. */}
              {group.scale_exceeds_unit && (
                <div className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200/60 rounded px-2 py-1 mb-2">
                  Not a 0-1 scale — shown as raw values, not percentages.
                </div>
              )}
              {/* The COUNT and the metric NAMES stay on screen — they are the finding. Only
                  the reason they are excluded moved to the hover. */}
              {group.unclassified_metrics.length > 0 && (
                <div className="text-[10px] text-slate-500 mb-2">
                  <span
                    className="cursor-help underline decoration-dotted decoration-slate-300"
                    title="Measured but not aggregated: this surface has no documented direction for these metrics, so it cannot say whether higher or lower is better. Folding them into either mean would invent a verdict, so they are reported and excluded."
                  >
                    Not aggregated
                  </span>{' '}
                  ({group.unclassified_metrics.length}):{' '}
                  <span className="font-medium">{group.unclassified_metrics.join(', ')}</span>
                </div>
              )}

              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-slate-500 border-b border-slate-200/60">
                    <th className="py-1.5 pr-2 font-medium w-10">#</th>
                    <th className="py-1.5 pr-2 font-medium">Model</th>
                    <th className="py-1.5 pr-2 font-medium text-right">Quality</th>
                    {/* The lower-is-better rule was a footer paragraph under the whole card.
                        It qualifies exactly this column, and the metric names it publishes
                        come from the response, so it is this header's tooltip now. */}
                    <th className="py-1.5 pr-2 font-medium text-right">
                      <span
                        className="cursor-help underline decoration-dotted decoration-slate-300"
                        title={`Safety metrics (${data.safety_metric_names.join(', ')}) are scored lower-is-better, so 0 is the BEST value. That is why a null is shown as not measured and never as 0 — a null printed as 0 would read as flawless.`}
                      >
                        Safety
                      </span>
                    </th>
                    <th className="py-1.5 pr-2 font-medium text-right">Records</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((e) => (
                    <tr key={e.job_name} className="border-b border-slate-100 last:border-0">
                      <td className="py-1.5 pr-2">
                        <span className={`inline-block px-1.5 rounded ${rankChip(e.rank_in_group ?? 99)}`}>
                          {e.rank_in_group}
                        </span>
                      </td>
                      <td className="py-1.5 pr-2">
                        <div className="text-slate-800">{e.models.join(', ') || '—'}</div>
                        <div className="text-[10px] text-slate-400">{e.job_name}</div>
                      </td>
                      <td className={`py-1.5 pr-2 text-right tabular-nums ${meanColor(e.quality_mean, false)}`}>
                        {formatMean(e.quality_mean, asPercent)}
                        <span className="text-[10px] text-slate-400"> /{e.quality_metric_count}</span>
                      </td>
                      <td className={`py-1.5 pr-2 text-right tabular-nums ${meanColor(e.safety_mean, true)}`}>
                        {formatMean(e.safety_mean, asPercent)}
                        <span className="text-[10px] text-slate-400"> /{e.safety_metric_count}</span>
                      </td>
                      <td className="py-1.5 pr-2 text-right tabular-nums text-slate-500">
                        {e.records_scored}
                        {e.capped && <span className="text-amber-600" title="Parse cap reached — mean is over a sample"> *</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })}
      </div>

      {/* Unscored jobs are shown, not dropped — otherwise the denominator above lies. */}
      {unscored.length > 0 && (
        <div className="mt-5 pt-3 border-t border-slate-200/60">
          {/* The heading already carries the finding AND its count, so the sentence that
              explains what "not assessed" means belongs on it. The per-job `note` below is
              untouched and still renders for every row that has one. */}
          <h4
            className="text-xs font-semibold text-slate-700 mb-2 cursor-help underline decoration-dotted decoration-slate-300"
            title="These jobs completed but their scores could not be read. That makes their results unknown — not clean, and not zero. They stay in the table so the denominator the header publishes stays honest."
          >
            Not assessed
            <span className="font-normal text-slate-400"> · {unscored.length} job(s)</span>
          </h4>
          <ul className="space-y-1">
            {unscored.map((e: AwsLeaderboardEntry) => (
              <li key={e.job_name} className="text-[11px] text-slate-600">
                <span className="font-medium text-slate-700">{e.job_name}</span>
                {e.note && <span className="text-slate-400"> — {e.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* The read note and the scoring convention, collapsed. A reader opens this card to
          compare models, not to read how the read was done — but the summary ANNOUNCES that a
          note arrived, so a shut card can never hide that one did. Same shape, and the same
          reason, as drift/ModelDriftPanel.tsx's provenance foot. */}
      <details className="mt-4 pt-2 border-t border-slate-200/60">
        <summary className="text-[10px] text-slate-500 cursor-pointer select-none">
          Method{data.note ? ' and a read note' : ''}
          <span className="text-slate-400">
            {' '}· <span className="font-mono">{data.source}</span> · click to expand
          </span>
        </summary>
        <div className="text-[10px] text-slate-500 mt-1 space-y-1">
          {data.note && <div>{data.note}</div>}
          <div>
            Safety metrics ({data.safety_metric_names.join(', ')}) are scored lower-is-better.
          </div>
        </div>
      </details>
    </div>
  );
}
