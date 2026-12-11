/**
 * The FOURTH BUCKET on /govern/cost/by-use-case, rendered so it cannot be silently absent.
 *
 * WHY THIS COMPONENT EXISTS. Three row-drops were probed live in
 * `govern_cost_service._fetch_by_use_case`, and all three made the published dollar total
 * wrong:
 *
 *   1. A row with NO `date` attribute was compared as `"" < cutoff`, which is true against
 *      every cutoff, so it was dropped from EVERY window. A $9.99 / 5-request row vanished
 *      and the endpoint published $12.00 against a store holding $21.99.
 *   2. A row with `date="not-a-date"` sorted ABOVE every cutoff, so it was counted in every
 *      window however old — published $19.77. The asymmetry with (1) is the tell: the same
 *      unreadable data deflated one number and inflated another.
 *   3. `round(cost, 2) <= 0` deleted a measured $0.00 row and a $0.004 row outright, and
 *      took their request counts with them.
 *
 * The backend now PARSES the date and classifies it into in-window / out-of-window /
 * UNDETERMINED, and undetermined is a fourth bucket alongside in and out rather than a
 * silent fourth answer folded into one of them. Its rows arrive in their own list with
 * their own count, dollars and request count, and `total_is_floor` says out loud that the
 * headline figure is then a lower bound.
 *
 * Moving that silence from the backend into the UI would not have fixed anything, which is
 * why every surface that renders a by-use-case total renders this next to it.
 *
 * THE RENDERER TRAPS THIS DELIBERATELY AVOIDS, all of them measured in this codebase:
 *   - `null <= 2` and `null < 1` are TRUE in JS, so a bare numeric comparison treats "never
 *     counted" as a small number. Every test here is `=== null` / `=== true`.
 *   - `[]` is truthy, so `data.window_undetermined && ...` would render an empty block.
 *   - `rows.length === 0` renders a reassuring "all clear" when data merely failed to load.
 *     The all-clear arm below fires only when `rows_scanned !== null`, i.e. when a census
 *     was actually taken. An absent census gets its own arm that says so.
 *   - `0 || 'unknown'` hides a real zero; `0 ?? 'unknown'` keeps it. Only `??` is used.
 */
import type { AwsUseCaseSpendResponse, AwsUseCaseSpend } from '../../../api/client';
import { Icon } from '../icons';

/**
 * Operator-facing label per `window_source`, keyed to the backend's closed set.
 *
 * EXPORTED so the set can be gated. The render falls back to the raw `window_source`,
 * which means a reason added on the backend does not break the page - it just surfaces
 * `undetermined-not-the-reported-grain` to a FinOps reader as though that were English.
 * A silent degradation like that is what a test is for; see
 * `src/tests/test_window_undetermined_bucket.test.ts`.
 */
export const REASON_LABEL: Record<string, string> = {
  'undetermined-no-date': 'No date recorded',
  'undetermined-unreadable-date': 'Date not readable',
  'undetermined-coarser-than-a-day': 'Date is a week/month bucket',
  // The GRAIN reason, and the only one whose fix is not the date stamping. The writer
  // emits the same dollars at four grains under four different `pk`s; the backend reports
  // one of them, so rows at the others are excluded rather than summed. `window_note`
  // (rendered as this cell's tooltip) quotes the stored `period`.
  'undetermined-not-the-reported-grain': 'Aggregated at a different grain',
};

const usd = (n: number) => `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Which of the four arms this payload calls for, as a PURE function.
 *
 * Extracted and exported because vitest runs here with no jsdom and no React Testing
 * Library, so a component body cannot be rendered in a test. The established pattern in
 * this module is to lift the decision out so the rules below are verifiable:
 *
 *   `hidden`        nothing to say - the fetch failed (the caller badges that), or it is
 *                   still in flight, or there is no total on screen to qualify.
 *   `census-absent` the server did not report a row census, so completeness is UNKNOWN.
 *                   Never rendered as an all-clear.
 *   `complete`      a census WAS taken and placed every row. An EARNED all-clear.
 *   `floor`         rows were excluded, so the total is a lower bound.
 */
export type WindowCensusArm = 'hidden' | 'census-absent' | 'complete' | 'floor';

export function windowCensusArm(
  data: AwsUseCaseSpendResponse | null,
  loading = false,
): WindowCensusArm {
  if (loading || data === null) return 'hidden';
  // `?? null` collapses the two shapes of "not reported": `undefined` is an older server
  // omitting the field, `null` is this server having attempted no scan. Neither is a count.
  const census = data.rows_scanned ?? null;
  const undeterminedRows = data.window_undetermined_row_count ?? null;
  if (census === null || undeterminedRows === null) {
    // Only worth saying beside a number it qualifies. `?.length` and not truthiness,
    // because `[]` is truthy and would make this arm unreachable.
    return data.by_use_case?.length ? 'census-absent' : 'hidden';
  }
  // `=== true`, not truthiness: `undefined` is not a floor claim. And `undeterminedRows
  // === 0` rather than `!undeterminedRows`, so a measured zero is what earns the all-clear
  // instead of an absent field doing it.
  if (data.total_is_floor !== true && undeterminedRows === 0) return 'complete';
  return 'floor';
}

export interface WindowUndeterminedNoticeProps {
  /** The raw by-use-case payload. `null` means the fetch failed; the caller badges that. */
  data: AwsUseCaseSpendResponse | null;
  /** In flight. Suppresses the notice rather than flashing a false all-clear. */
  loading?: boolean;
  /** The total this notice is qualifying, so the gap can be stated against it. */
  total?: number;
  className?: string;
}

export default function WindowUndeterminedNotice({
  data,
  loading = false,
  total,
  className = '',
}: WindowUndeterminedNoticeProps) {
  const arm = windowCensusArm(data, loading);
  // A failed read is the caller's badge to render, not ours to reinterpret as "no gap".
  if (arm === 'hidden' || data === null) return null;

  const census = data.rows_scanned ?? null;
  const undeterminedRows = data.window_undetermined_row_count ?? null;
  const inWindow = data.rows_in_window ?? null;
  const outOfWindow = data.rows_out_of_window ?? null;
  // Rows the scan saw that are not spend records at all — the backend's spend table also
  // holds the aggregator's sync cursors. `?? null` and not `?? 0`: an older server omitting
  // the field has not told us there are none, and the two must not read the same.
  const nonSpend = data.non_spend_rows ?? null;
  // `rows_scanned` means "rows the scan saw" and includes the non-spend rows, so it is the
  // wrong denominator for any sentence about SPEND rows. Falls back to `census` when the
  // server did not report the split, which is honest: the two were equal before the split
  // existed, and guessing a subtraction from an absent field is not.
  const spendRows = census === null ? null : census - (nonSpend ?? 0);

  // ── ARM 1: the census was never taken ──
  // `not-configured` / `unavailable-fallback` send null rather than 0, because 0 would
  // assert "the store holds no undetermined rows" about a store nobody read.
  if (arm === 'census-absent' || census === null || undeterminedRows === null) {
    return (
      <div
        className={`rounded-xl border border-dashed border-slate-300 bg-slate-50/80 px-4 py-3 ${className}`}
      >
        <div className="flex items-start gap-2">
          <Icon name="information-circle" className="w-4 h-4 text-slate-400 mt-px shrink-0" />
          <div className="text-[11px] leading-relaxed text-slate-600">
            <span className="font-semibold text-slate-700">Row census not reported.</span>{' '}
            This build&apos;s server did not say how many spend rows it read, so whether this
            total covers every stored row is unknown. It is not a confirmed complete figure.
          </div>
        </div>
      </div>
    );
  }

  // ── ARM 2: the census was taken and nothing was undetermined ──
  // An EARNED all-clear. `census` is a measured number here, including a measured 0.
  //
  // "scanned ROW", not "scanned spend row": `census` is every row the scan saw, and the
  // spend table also holds the aggregator's sync cursors. Claiming those were "placed
  // inside or outside the window" would be the same overclaim in the all-clear that
  // counting them as undetermined spend was in the floor arm — and the breakdown in
  // brackets would not add up to the number in front of it.
  if (arm === 'complete') {
    return (
      <div className={`flex items-center gap-1.5 text-[11px] text-slate-400 ${className}`}>
        <Icon name="check-circle" className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
        <span>
          Complete: all {census.toLocaleString()} scanned row{census === 1 ? '' : 's'}{' '}
          accounted for
          {inWindow === null || outOfWindow === null
            ? ''
            : ` (${inWindow.toLocaleString()} in, ${outOfWindow.toLocaleString()} older than the window${
                // Only stated when there were some. A trailing ", 0 not spend records" on
                // every clean store is noise, and `=== null` keeps an absent field from
                // rendering as a measured zero.
                nonSpend === null || nonSpend === 0
                  ? ''
                  : `, ${nonSpend.toLocaleString()} not spend record${nonSpend === 1 ? '' : 's'}`
              })`}
          .
        </span>
      </div>
    );
  }

  // ── ARM 3: rows were excluded, so the total is a FLOOR ──
  const excludedCost = data.window_undetermined_cost_usd ?? null;
  const excludedRequests = data.window_undetermined_request_count ?? null;
  const groups: AwsUseCaseSpend[] = data.window_undetermined ?? [];
  // The four reasons do NOT share one fix, so the footer cannot state one. Three are fixed
  // at the aggregator's date stamping; the grain reason is fixed by making the writer and
  // the reader agree on a grain, and telling an operator to go and fix a date that is
  // already correct is the same class of defect as the backend message that blamed a
  // missing table for a wrong region. `.some`, not an either/or, because a store can
  // present both at once.
  const hasGrainReason = groups.some(r => r.window_source === 'undetermined-not-the-reported-grain');
  const hasDateReason = groups.some(
    r => r.window_source !== undefined && r.window_source !== 'undetermined-not-the-reported-grain',
  );

  return (
    <div
      className={`rounded-xl border border-dashed border-amber-300 bg-amber-50/70 px-4 py-3 ${className}`}
    >
      <div className="flex items-start gap-2">
        <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 mt-px shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-semibold text-amber-900">
            {/* "a floor, not a total" is the headline, because the number next to this card
                is the thing being qualified. */}
            {total === undefined ? 'This total is a floor' : `${usd(total)} is a floor, not the whole`}
            {' — '}
            {/* Denominator is SPEND rows, not every row the scan saw. The sync-cursor rows
                in this table are not spend records, and counting them here would inflate
                the denominator of a ratio the operator reads as "how much of my spend data
                is unplaceable". */}
            {undeterminedRows.toLocaleString()} of {(spendRows ?? census).toLocaleString()} scanned
            spend row{(spendRows ?? census) === 1 ? '' : 's'} could not be placed in this window
          </div>
          <div className="text-[11px] leading-relaxed text-amber-800 mt-1">
            {excludedCost === null ? (
              'The excluded dollar amount was not reported.'
            ) : (
              <>
                <span className="font-semibold tabular-nums">{usd(excludedCost)}</span>
                {excludedRequests === null
                  ? ''
                  : ` and ${excludedRequests.toLocaleString()} request${excludedRequests === 1 ? '' : 's'}`}{' '}
                sit outside the figure above. Their spend date is absent, unreadable, or a
                coarser period bucket
                {hasGrainReason
                  ? `, or they are aggregated at a grain other than the ${data.reported_grain ?? 'reported'} one reported here`
                  : ''}
                , so they are neither inside nor outside the window — they are not dropped and
                not counted.
              </>
            )}
          </div>

          {/* The rows themselves, so the fix is actionable rather than just disclosed.
              `groups.length` is read directly: `[]` is truthy, so guarding on the array
              would render an empty table. */}
          {groups.length > 0 && (
            <table className="w-full mt-2 text-[11px]">
              <thead>
                <tr className="text-amber-700/70 text-[10px] uppercase tracking-wide text-left">
                  <th scope="col" className="font-medium pb-1">Billing token</th>
                  <th scope="col" className="font-medium pb-1">Why undetermined</th>
                  <th scope="col" className="font-medium pb-1 text-right">Excluded</th>
                  <th scope="col" className="font-medium pb-1 text-right">Requests</th>
                </tr>
              </thead>
              <tbody>
                {groups.map(r => (
                  <tr
                    key={`${r.use_case_id}:${r.window_source ?? 'undetermined'}`}
                    className="border-t border-amber-200/60"
                  >
                    <td className="py-1 pr-2 font-mono text-amber-900 break-all">
                      {/* A blank token is a fact (`no-slug`), so it is labelled, not hidden. */}
                      {r.use_case_id || <span className="italic font-sans text-amber-700">(no token)</span>}
                    </td>
                    <td className="py-1 pr-2 text-amber-800" title={r.window_note ?? undefined}>
                      {REASON_LABEL[r.window_source ?? ''] ?? r.window_source ?? 'Unspecified'}
                    </td>
                    <td className="py-1 text-right tabular-nums text-amber-900">{usd(r.total_cost_usd)}</td>
                    <td className="py-1 text-right tabular-nums text-amber-800">
                      {r.request_count.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className="text-[10px] text-amber-700/80 mt-2">
            {hasDateReason && (
              <>
                Fix at the spend aggregator: every row it writes needs an ISO (YYYY-MM-DD) UTC
                day.{' '}
              </>
            )}
            {hasGrainReason && (
              <>
                The aggregator writes the same spend under an hourly, daily, weekly and monthly
                key, so rows at another grain are excluded here rather than added — adding them
                would count the same dollars twice. Pin the writer to one grain, or ask for a
                grain selector on this view.
              </>
            )}
            {!hasGrainReason && (
              <>
                Weekly and monthly roll-ups also double-count the daily rows beneath them, so
                they are excluded here rather than added.
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
