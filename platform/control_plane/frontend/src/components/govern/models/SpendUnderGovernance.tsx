/**
 * SPEND × GOVERNANCE — the dashboard's centrepiece.
 *
 * See `dashboardSpendDerive.ts` for the join, why per-model cost IS measured here (an
 * earlier note of mine said it was not, and that note is superseded in place), why the two
 * windows legitimately differ, and why an unmatched row is published rather than dropped.
 *
 * ── WHAT THIS SURFACE WILL NOT DO ─────────────────────────────────────────────────────────
 * It will not act. Every control is either a FILTER on this card's own rows or a navigation
 * to the section that owns the write — the approval queue, the evaluation launcher —
 * because an approval taken from a cost table is an approval taken without reading the
 * evidence. A URL MAY PRESELECT, A URL MAY NEVER ACT.
 *
 * ── THE TILES FILTER IN PLACE, AND THE FILTER IS LOCAL STATE ON PURPOSE ───────────────────
 * A filter is a read, so it would be legitimate in a url — but `?scope=` ALREADY MEANS
 * something else in this module (an `AttentionKey` handed to `scopeRows`), and a second key
 * meaning "the cost rows one tile summed over" is how two filters end up quietly disagreeing
 * about one word. `dashboardSpendDerive.ts` carries the full argument, including why no
 * scope key could ever express these three sets.
 */

import { useCallback, useEffect, useState } from 'react';

import { governCostApi, type AwsCostModelBreakdown } from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { useModelOnboarding } from './useModelOnboarding';
import {
  shareOfTotal,
  spendListView,
  spendTallies,
  spendUnderGovernance,
  SPEND_FILTERS,
  type SpendFilterKey,
  type SpendRow,
  type SpendUnderGovernance as Joined,
} from './dashboardSpendDerive';

const MAX_ROWS = 8;

function money(n: number): string {
  return `$${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

/** A share, or an explicit dash. Never "NaN%", never a 0 standing in for an unknown. */
function Share({ part, total }: { part: number; total: number }) {
  const pct = shareOfTotal(part, total);
  if (pct === null) {
    return <span className="text-[10px] italic text-slate-400">no spend to divide</span>;
  }
  return <span className="text-[10px] text-slate-500 tabular-nums">{pct.toFixed(1)}% of spend</span>;
}

const CONCERN_META: Record<NonNullable<SpendRow['concern']>, { label: string; cls: string; why: string }> = {
  unmatched: {
    label: 'not in the model list',
    cls: 'bg-purple-50 text-purple-700 border-purple-200',
    why: 'Cost Explorer billed this name and no model in the governed list carries it. Either the catalog is missing a model that is costing money, or the name parsed out of the AWS usage type does not match the catalog spelling. Both are worth knowing; neither is nothing.',
  },
  not_evaluated: {
    label: 'never evaluated',
    cls: 'bg-rose-50 text-rose-700 border-rose-200',
    why: 'No evaluation job has ever scored this model, so there is no evidence to judge. Worse than a failing gate, because a failure is a decision someone can act on and an absence is not.',
  },
  gate_failing: {
    label: 'fails the gate',
    cls: 'bg-rose-50 text-rose-700 border-rose-200',
    why: 'MEASURED against the policy thresholds and found short. A real failure, not an absence of evidence.',
  },
  not_approved: {
    label: 'no approval on record',
    cls: 'bg-amber-50 text-amber-800 border-amber-200',
    why: 'Evaluated and past the gate, but no human decision is recorded. Note that approving restricts nothing today - the stage that would PREVENT an unapproved model being invoked is stage 7.',
  },
};

/**
 * THE THREE TILES, AS A TOTAL RECORD KEYED BY THE FILTER KEY.
 *
 * Not an array of objects each carrying its own `key`. A `Record<SpendFilterKey, …>` makes
 * the relationship an accounting identity the compiler checks: a fourth filter key does not
 * compile until it has a tile, a tile that is not a filter key does not compile at all, and
 * the ORDER on screen comes from `SPEND_FILTERS` so there is one list and not two. This
 * module has already paid for the alternative — a hand-kept list whose total was summed over
 * itself, and a `stage: number` prop that let two section headers claim the wrong stage.
 *
 * `label` is the tile's caption AND the subject of the filter sentence below, so the two
 * cannot drift into describing different sets.
 */
const TILES: Record<SpendFilterKey, {
  label: string;
  /** The section that owns the WRITE this tile's gap needs. A read; it only navigates. */
  section: string;
  navLabel: string;
  why: string;
  navWhy: string;
}> = {
  not_approved: {
    label: 'no approval on record',
    section: 'approve',
    navLabel: 'Go to Approve',
    why: 'Spend on models with no recorded human decision. Approving restricts nothing today, so this is an evidence gap rather than an access-control one.',
    navWhy: 'Opens the Approve section, which owns the recorded decision. It shows its own full list and is NOT narrowed to these rows - the filter on this card is, exactly, because these rows ARE the ones the amount was summed over.',
  },
  not_evaluated: {
    label: 'never evaluated',
    section: 'evaluate',
    navLabel: 'Go to Evaluate',
    why: 'Spend on models that have never been scored at all. A subset of the unapproved figure, and the worse half of it: there is no evidence to approve.',
    navWhy: 'Opens the Evaluate section, which owns the evaluation launcher. It shows its own full list and is NOT narrowed to these rows.',
  },
  gate_failing: {
    label: 'fails the gate',
    section: 'evaluate',
    navLabel: 'Go to Evaluate',
    why: 'Spend on models MEASURED against the thresholds and found short. Measured failures only - never-evaluated models are not counted here, and nor is a verdict the gate could not reach.',
    navWhy: 'Opens the Evaluate section, which owns the thresholds and the re-run. It shows its own full list and is NOT narrowed to these rows.',
  },
};

function Row({ row, total, onSelectModel }: {
  row: SpendRow;
  total: number;
  onSelectModel: (modelId: string) => void;
}) {
  const meta = row.concern === null ? null : CONCERN_META[row.concern];
  const pct = shareOfTotal(row.amount, total);
  return (
    <li className="flex items-center gap-2 py-1.5 border-b border-slate-100 last:border-0">
      <span className="w-28 sm:w-40 shrink-0 min-w-0">
        {row.spine === null ? (
          <span className="text-[11px] text-slate-700 truncate block">{row.model}</span>
        ) : (
          <button
            type="button"
            onClick={() => onSelectModel(row.spine!.model_id)}
            title="Opens this model's dossier - the evidence behind its stage. A read; it changes nothing."
            className="text-[11px] text-blue-600 hover:underline truncate block text-left w-full"
          >
            {row.model}
          </button>
        )}
      </span>

      {/* A proportional bar, drawn as a div rather than a chart. A zero-width bar for a
          rounding-to-zero row still leaves its NUMBER on screen, which is the failure mode
          a Recharts bar had here: it emitted no rectangle at all for a zero and the row
          vanished. */}
      <span className="flex-1 min-w-0 h-1.5 bg-slate-100 rounded-full overflow-hidden hidden sm:block">
        <span
          className={`block h-full rounded-full ${row.concern === null ? 'bg-emerald-400' : 'bg-rose-400'}`}
          style={{ width: pct === null ? '0%' : `${Math.max(pct, 0.5)}%` }}
        />
      </span>

      <span className="text-[11px] font-semibold text-slate-900 tabular-nums w-16 text-right shrink-0">
        {money(row.amount)}
      </span>

      <span className="w-32 sm:w-40 shrink-0 text-right">
        {meta ? (
          <span
            className={`text-[9px] px-1.5 py-0.5 rounded border cursor-help ${meta.cls}`}
            title={meta.why}
          >
            {meta.label}
          </span>
        ) : (
          <span
            className="text-[9px] px-1.5 py-0.5 rounded border bg-emerald-50 text-emerald-700 border-emerald-200 cursor-help"
            title="Evaluated, past the gate and approved. Fully governed spend."
          >
            governed
          </span>
        )}
      </span>
    </li>
  );
}

export default function SpendUnderGovernance({
  onSeeSection, onSelectModel,
}: {
  /** To the section that owns the write. This card navigates and never acts. */
  onSeeSection: (section: string, sub: string | null, scope: string | null) => void;
  /**
   * To one model's dossier — `?model=`.
   *
   * A SEPARATE PROP, not `onSeeSection('inventory', null, modelId)`. `scope` carries an
   * `AttentionKey` so a section can filter to the rows a finding counted; passing a model
   * id through it would be a second, undeclared meaning for one parameter, and the
   * receiving section would filter on a key it has never heard of and silently show
   * everything. That is the `?stage=gated` defect this module already fixed once — "All
   * models" under a url still claiming a filter.
   */
  onSelectModel: (modelId: string) => void;
}) {
  /**
   * BOTH SIDES OF THE JOIN, EACH ITS OWN READ.
   *
   * The model list comes through the shared hook (one network call across the dashboard's
   * three consumers of it); the cost breakdown is this card's alone, since nothing else on
   * the page needs it. Both carry their own `live`/`source`/`note` and both are checked
   * before the join runs — see the guard below for why a one-sided join is not a partial
   * answer but a wrong one.
   */
  const { data: spine, loading: spineLoading } = useModelOnboarding();

  const [cost, setCost] = useState<AwsCostModelBreakdown | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  /**
   * WHICH TILE THE LIST IS NARROWED TO, OR NULL FOR EVERY ROW.
   *
   * Local, not a search param. See the file docblock: `?scope=` is taken, and the rows a
   * tile summed over are not expressible as a scope key at all because `scopeRows` has no
   * cost data to weight them by.
   */
  const [filter, setFilter] = useState<SpendFilterKey | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setCost(await governCostApi.byModel());
      setFailed(false);
    } catch {
      setCost(null);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const pending = loading || spineLoading;

  /**
   * BOTH SIDES MUST HAVE ANSWERED. A join over one measured side and one failed side is
   * not a partial answer, it is a wrong one: every cost row would land in `unmatched` and
   * the card would report 100% of spend as outside the governed list.
   */
  const joined: Joined | null =
    cost !== null && cost.live && spine !== null && spine.live
      ? spendUnderGovernance(cost, spine.rows)
      : null;

  /**
   * THE FILTER AND THE CAP ARE APPLIED IN THE DERIVE, not with a `slice` down in the JSX.
   *
   * It returns four counts rather than one list because the honest version of a filtered
   * list needs all four: what is on screen, what the filter matched, what the cap held back,
   * and what the filter hid. "3 of 15" over the top 8 of a 14-row match is a true-looking
   * sentence about the wrong number.
   */
  const view = joined === null ? null : spendListView(joined.rows, filter, MAX_ROWS);
  const tallies = joined === null ? null : spendTallies(joined);

  return (
    <div className="rounded-xl border border-slate-200/60 bg-white/80 backdrop-blur-sm shadow-sm p-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3
              className="text-sm font-semibold text-slate-900 cursor-help"
              title="What the estate spends, against whether anyone signed the models off. Both halves were already on the wire and had never been joined: separately they are a finance report and a compliance report, and only together do they answer whether the money is going somewhere approved."
            >
              Spend by approval state
            </h3>
            {pending
              ? <PendingDataBadge api="govern/cost/by-model" />
              : <LiveDataBadge
                  live={cost?.live === true && spine?.live === true}
                  source={cost?.source}
                  detail={cost?.note ?? undefined}
                />}
          </div>
          {joined && (
            /* ── THE PERIOD, AND THE TWO-WINDOW CAVEAT ON HOVER ──────────────────────────
               A caption, rendered the way the rest of this module renders captions (a
               `div`, not body copy). The caveat behind it is a METHOD note, which is where
               this module's convention puts definitions and methods — but it is not
               optional reading, so the fact that the windows differ is on the visible line
               and only the explanation is on hover. Without it a reader meets a model that
               is the largest line of spend AND marked not-in-use and concludes one of the
               two numbers is broken. Both are right. */
            <div
              className="text-[10px] text-slate-500 mt-0.5 tabular-nums cursor-help"
              title={`Spend covers ${joined.periodStart} to ${joined.periodEnd}, six months of Cost Explorer data. A model's in-production state comes from invocation metrics over roughly the last 30 days. So a model can be the largest line of spend here and still read as not currently invoked, and both are correct - they are different questions over different windows, not a contradiction.`}
            >
              Cost Explorer, {joined.periodStart} to {joined.periodEnd}
              {joined.windowMismatch && (
                <span className="text-slate-400"> · in-production state is a 30-day window</span>
              )}
            </div>
          )}
        </div>
        {joined && (
          <div className="text-right shrink-0">
            <div className="text-xl font-semibold text-slate-900 tabular-nums">
              {money(joined.total)}
            </div>
            <div className="text-[10px] text-slate-500">on models in this window</div>
          </div>
        )}
      </div>

      {pending && (
        <div className="mt-3 space-y-2">
          <div className="h-12 bg-slate-100 rounded animate-pulse" />
          <div className="h-24 bg-slate-50 rounded animate-pulse" />
        </div>
      )}

      {!pending && joined === null && (
        <p className="text-[11px] text-slate-500 mt-2 leading-snug">
          {failed || cost?.live !== true
            ? 'Cost Explorer did not answer, so spend is UNKNOWN for this window rather than zero.'
            : 'The model list could not be read, so spend cannot be attributed to a governance state. The spend itself is unaffected - it is the join that is missing.'}
          {' '}Nothing on this card is shown rather than shown wrong: a join with one side
          missing would report every dollar as outside the governed list.
        </p>
      )}

      {joined && view && tallies && (
        <>
          {/* ── THE THREE SHARES. Independent tallies of the SAME total, never segments of
                one bar: a never-evaluated model is also unapproved and belongs in both, so
                a stacked bar would imply they sum and overstate the exposure. ── */}
          {/* ── EACH TILE FILTERS THE LIST BELOW. IT USED TO NAVIGATE, AND COULD NOT ────
                `scope` carries an `AttentionKey` and the receiving section filters its rows
                with `scopeRows(key)`. None of this card's three sets is one of those keys:
                `gateFailing` is EVERY model with a failing verdict that has spend, while
                the nearest key, `in_use_failing`, is `failingInProduction` — in production
                AND failing. Passing it would send a reader to a list that does not contain
                the models the amount beside it was computed over, which is this module's
                `?stage=gated` defect exactly: a url claiming a filter it does not apply.

                A NEW SCOPE KEY CANNOT FIX IT EITHER, which is the constraint that decided
                this design: `scopeRows(key, rows)` is handed the model rows alone and has
                no cost data, so a spend-weighted scope could only ever render a superset of
                the models the amount came from. Filtering HERE is exact by construction,
                because these rows are the set each tile summed over.

                So the primary click filters in place and the navigation survives as a
                clearly-labelled secondary control — still useful, because the write lives
                in that section and not on this card. EVERY SCOPE PASSED FROM HERE IS `null`
                and must stay that way. ── */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-3">
            {SPEND_FILTERS.map((key) => {
              const tile = TILES[key];
              const amount = tallies[key];
              const active = filter === key;
              return (
                <div
                  key={key}
                  className={`rounded-lg border p-2.5 transition-colors ${
                    active
                      ? 'border-blue-300 bg-blue-50/70 ring-1 ring-blue-200'
                      : 'border-slate-200/60 bg-slate-50/60'
                  }`}
                >
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(active ? null : key)}
                    title={active
                      ? 'Showing only these models in the list below. Click again to show every model with spend.'
                      : 'Shows only the models this amount was summed over, in the list below. Exact rather than approximate: those rows are what the amount is a sum of. Nothing leaves the total and no new read is made.'}
                    className="w-full text-left"
                  >
                    <div className="flex items-start justify-between gap-1">
                      <span className="text-base font-semibold text-slate-900 tabular-nums">
                        {money(amount)}
                      </span>
                      <Icon
                        name={active ? 'x-mark' : 'funnel'}
                        className={`w-3 h-3 shrink-0 mt-1 ${active ? 'text-blue-600' : 'text-slate-400'}`}
                      />
                    </div>
                    {/* "of which" ON THE SUBSET TILES, because the three percentages share
                        ONE denominator and do NOT partition it. Measured on the live estate:
                        100.0% + 67.1% + 11.0% = 178% of spend, three tiles side by side,
                        with the nesting disclosed only in `tile.why` on HOVER. Scanned
                        rather than hovered, that reads as a breakdown that does not add up.
                        `never evaluated` and `fails the gate` are both subsets of the
                        unapproved figure (and disjoint from each other: a measured failure
                        is not a never-evaluated model), so the label now says so on screen
                        and the arithmetic stops looking broken. */}
                    <div className="text-[10px] text-slate-600 cursor-help" title={tile.why}>
                      {key === 'not_approved' ? tile.label : `of which: ${tile.label}`}
                    </div>
                    <Share part={amount} total={joined.total} />
                  </button>
                  {/* THE SECONDARY ACT, and it is a read: the section that owns the write.
                      `scope` is `null` - see the block comment above. */}
                  <button
                    type="button"
                    onClick={() => onSeeSection(tile.section, null, null)}
                    title={tile.navWhy}
                    className="mt-1.5 inline-flex items-center gap-1 text-[10px] text-blue-600 hover:underline"
                  >
                    {tile.navLabel}
                    <Icon name="arrow-right" className="w-3 h-3 shrink-0" />
                  </button>
                </div>
              );
            })}
          </div>

          {/* The two-window caveat used to be a paragraph here. It is on the period caption
              above, visible as a clause and explained on hover — see that comment. */}

          {filter !== null && (
            /* ── WHAT THE FILTER IS SHOWING, AND WHAT IT IS NOT ──────────────────────────
                 Four numbers, because a reader who meets three rows where there were
                 fifteen must be able to tell "the rest do not match" from "the rest are
                 gone" from "the rest match and did not fit". The second reading is the
                 dangerous one: it would make the tile amounts above look overstated.
                 Captions, so `div`s - this file's two paragraphs are both spoken for. */
            <div className="mt-2 rounded-lg border border-blue-200/70 bg-blue-50/60 px-2.5 py-1.5 flex items-start gap-2">
              <Icon name="funnel" className="w-3 h-3 text-blue-600 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="text-[10px] text-blue-900 leading-snug tabular-nums">
                  Filtered to {TILES[filter].label}: showing {view.visible.length} of{' '}
                  {view.matched} matching model{view.matched === 1 ? '' : 's'}.
                  {view.capped > 0 && view.capThreshold !== null && (
                    <span>
                      {' '}The {MAX_ROWS} largest are on screen; {view.capped} more match
                      and sit below {money(view.capThreshold)}.
                    </span>
                  )}
                </div>
                <div className="text-[10px] text-blue-800/80 leading-snug tabular-nums">
                  {view.hidden} of the {view.overall} models with spend in this window
                  {view.hidden === 1 ? ' is' : ' are'} hidden by this filter, not removed:
                  every amount on this card still counts all {view.overall}.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFilter(null)}
                title="Clears the filter and shows every model with spend in this window."
                className="shrink-0 inline-flex items-center gap-1 text-[10px] text-blue-700 hover:underline"
              >
                <Icon name="x-mark" className="w-3 h-3 shrink-0" />
                Show all
              </button>
            </div>
          )}

          <ul className="mt-3">
            {view.visible.map((r) => (
              <Row
                key={r.model}
                row={r}
                total={joined.total}
                onSelectModel={onSelectModel}
              />
            ))}
            {view.none && (
              /* NOTHING TO RENDER SAYS SO. A blank list under a populated tile reads as a
                 broken card, and under a filter it reads as "the models vanished". The two
                 arms are different facts and are worded differently on purpose. */
              <li className="py-2 text-[10px] text-slate-500 leading-snug">
                {filter === null
                  ? 'Cost Explorer returned no model spend for this window. A measured zero, not a failed read - the badge above is live.'
                  /* "falls under" rather than the label as a verb: the three labels are a
                     noun phrase, a past participle and a verb phrase, and only a frame that
                     quotes the label reads correctly for all three. */
                  : `Nothing matches this filter: no model with spend in this window falls under "${TILES[filter].label}". All ${view.overall} are still listed - use Show all above.`}
              </li>
            )}
          </ul>

          {filter === null && view.capped > 0 && view.capThreshold !== null && (
            /* A count with its threshold. A caption, so a `div` like the rest. When a
               filter IS active the same two numbers are in the bar above, said against the
               filtered denominator, so printing them twice would invite reading one as the
               other. */
            <div className="text-[10px] text-slate-500 mt-1.5 tabular-nums">
              {view.capped} further model
              {view.capped === 1 ? '' : 's'} with spend below{' '}
              {money(view.capThreshold)}, included in the total above.
            </div>
          )}

          {/* ── THE TWO DISCLOSURES, IN ONE PARAGRAPH ───────────────────────────────────
              They were two, and they are one because they answer the same question — "is
              the total above the whole bill?" — in opposite directions. Unmatched spend is
              IN the total and unaccounted for by the governed list; guardrail spend is OUT
              of it and correctly so. A reader checking the arithmetic needs both at once,
              and this module's convention is to spend a paragraph on a number rather than
              on a definition.

              Each clause is conditional, so the sentence says only what is true: on an
              estate with no unmatched spend the first clause is simply absent. */}
          {(joined.unmatched > 0 || joined.guardrails > 0) && (
            <p className="text-[10px] text-slate-600 mt-1.5 leading-snug">
              {joined.unmatched > 0 && (
                <>
                  <span className="text-purple-800">{money(joined.unmatched)}</span> of the
                  total above is billed against a name no model in the governed list
                  carries, so it is spend the list does not account for — kept in rather
                  than dropped.{' '}
                </>
              )}
              {joined.guardrails > 0 && (
                <>
                  A further {money(joined.guardrails)} is metered against guardrail
                  invocations, which are not a model and are EXCLUDED from the total rather
                  than counted as unattributed spend.
                </>
              )}
            </p>
          )}

          <div className="mt-2.5 pt-2 border-t border-slate-100 flex items-center gap-1.5">
            <Icon name="information-circle" className="w-3 h-3 text-slate-400 shrink-0" />
            <span className="text-[10px] text-slate-500 leading-snug">
              Model names are parsed out of the Cost Explorer usage type, so a SKU in neither
              known format will not join and lands in the unaccounted figure.
            </span>
          </div>
        </>
      )}
    </div>
  );
}
