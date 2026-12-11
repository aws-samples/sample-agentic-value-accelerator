/**
 * BudgetVariance — Budget vs Actual variance analysis for FinOps
 *
 * Integrates:
 * - Budgeted costs from businessCasesApi (Plan module cost models)
 * - Actual spend from governCostApi (AWS Cost Explorer)
 * - Variance calculation with trend comparison
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHY EVERY VARIANCE FIGURE IS NULLABLE: THE HEADLINE WAS A FABRICATED -100.0%
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * `AwsCostSummary` carries this repo's honest-degrade triple, and `live` is a statement
 * about THE READ, never about the row count: a measured zero is `live: true, total: 0`.
 * On a FAILED read the response still arrives with well-typed ZEROS.
 *
 * This component resolved that with `costSummary?.total || 0` and then gated only the
 * BADGE on `costSummary.live`. The consequence, traced through the arithmetic below:
 *
 *   totalActual      = 0                         (a failed read, not a measured zero)
 *   totalVariance    = 0 - totalBudgeted         (the whole approved budget)
 *   totalVariancePct = -100.0                    (for ANY non-zero budget)
 *   varianceStatus   = 'success'                 (-100 < -10, the "under budget" band)
 *
 * So a Cost Explorer failure rendered as a green, confident, four-tile story: "$0 Actual
 * Spend", "Variance <entire budget> / Under budget" with an emerald down-arrow, and
 * "-100.0% / Within tolerance". A badge qualifies provenance; it does not stop $0.00
 * reading as "nothing was spent".
 *
 * AND IT WAS PROMOTED TO A RECOMMENDATION. The Insights list rendered "Spend is 100%
 * under budget. Consider reallocating unused capacity." — advice derived entirely from a
 * read that did not happen, on a surface whose whole purpose is to inform a reallocation
 * decision. An unmeasured figure that someone can ACT on is the worst form of this
 * defect, so the advice is withheld with the number rather than merely caveated.
 *
 * THE WORKING SIBLING: `operations/CapacityPlanning.tsx` reads the SAME `AwsCostSummary`
 * and already gates it `costSummary !== null && costSummary.live` before rendering a
 * dollar. This file now agrees with it.
 *
 * The budget side is NOT affected: it comes from the business-case list, which is
 * measured independently, so "Total Budgeted" keeps rendering when spend is unknown.
 * Only the figures that need an ACTUAL — actual, variance, variance % and the advice
 * derived from them — go to an em dash.
 *
 * The predicates are exported pure functions so a gate can DRIVE the logic. This repo's
 * record is that a `toContain` over raw source is satisfied by the docblock describing
 * the line, so the gate must not be a source scan.
 */
import { useState, useEffect, useMemo } from 'react';
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Legend, ReferenceLine,
} from 'recharts';
import type { Formatter, ValueType, NameType } from 'recharts/types/component/DefaultTooltipContent';
import {
  businessCasesApi, governCostApi,
  type BusinessCase, type AwsCostSummary,
} from '../../../api/client';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import StatCard, { type StatCardVariant } from '../StatCard';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { Icon } from '../icons';

// Tooltip styling to match FinOps house style
const tooltipStyle = {
  background: '#1e293b',
  border: 'none',
  borderRadius: '8px',
  color: '#f8fafc',
  fontSize: '11px',
  padding: '8px 12px',
};

const usd = (n: number, dp = 0) =>
  `$${n.toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;

const pct = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;

/**
 * A row's `actual`, `variance` and `variancePct` are `number | null`, and null means
 * APPORTIONMENT DID NOT RUN — the actual spend was never measured. Collapsing that to 0
 * publishes "this business case spent nothing", which is the fabrication this file
 * carried. `budgeted` is never null: it is measured from the business-case list.
 */
interface BudgetVsActualRow {
  name: string;
  budgeted: number;
  actual: number | null;
  variance: number | null;
  variancePct: number | null;
  source: 'business-case' | 'aws-budget';
}

interface MonthlyComparison {
  month: string;
  budgeted: number;
  actual: number;
  variance: number;
}

// ════════════════════════════════════════════════════════════════════════════════════════
// THE DECIDABLE PREDICATES, EXPORTED SO A GATE CAN TEST LOGIC RATHER THAN SCAN JSX.
// ════════════════════════════════════════════════════════════════════════════════════════

/**
 * The cost summary, but only when the server says it actually READ Cost Explorer.
 *
 * `null` covers two states that must both suppress a dollar figure and that are reported
 * differently by the caller: the fetch never answered (`cost === null`), and the server
 * answered with a degrade (`live === false`, well-typed zeros). Only the second is
 * entitled to a Demo badge, because only it is a statement the server made.
 *
 * NOT a row-count test. `by_month: []` with `live: true` is a legitimate measured empty
 * window, and `total: 0` with `live: true` is a real zero bill.
 */
export function measuredCostSummary(cost: AwsCostSummary | null): AwsCostSummary | null {
  return cost !== null && cost.live === true ? cost : null;
}

export interface VarianceTotals {
  budgeted: number;
  /** `null` when spend was not measured. Never 0 for an unmeasured read. */
  actual: number | null;
  variance: number | null;
  variancePct: number | null;
}

/**
 * Budget-vs-actual arithmetic with the unmeasured case propagated rather than absorbed.
 *
 * TWO INDEPENDENT REASONS THERE MAY BE NO PERCENTAGE, and the old code conflated both
 * with a plain `0`:
 *   - no ACTUAL   the Cost Explorer read failed. `actualSpend === null`.
 *   - no DENOMINATOR  there is no approved budget. `totalBudgeted === 0`, and the old
 *                     expression returned `0` here, i.e. "exactly on budget".
 */
export function varianceTotals(
  totalBudgeted: number,
  actualSpend: number | null,
): VarianceTotals {
  if (actualSpend === null) {
    return { budgeted: totalBudgeted, actual: null, variance: null, variancePct: null };
  }
  const variance = actualSpend - totalBudgeted;
  return {
    budgeted: totalBudgeted,
    actual: actualSpend,
    variance,
    variancePct: totalBudgeted > 0 ? (variance / totalBudgeted) * 100 : null,
  };
}

/**
 * The colour a variance earns. **The COLOUR is withheld with the number**, because
 * `success` emerald over an unmeasured -100% is the all-clear this file used to paint: a
 * reader scanning for green does not re-read the badge.
 */
export function varianceVariant(variancePct: number | null): StatCardVariant {
  if (variancePct === null) return 'muted';
  if (variancePct > 15) return 'danger';
  if (variancePct > 5) return 'warning';
  if (variancePct < -10) return 'success';
  return 'info';
}

/**
 * Which Insight the variance earns.
 *
 * `null` MEANS UNMEASURED AND NOTHING ELSE, which is the point. "Spend is 100% under
 * budget. Consider reallocating unused capacity." is an instruction, and it was reachable
 * from a failed read for any non-zero budget. A recommendation derived from an unmeasured
 * figure must not render at all — caveating it still leaves the sentence on screen for
 * someone to act on.
 *
 * `'quiet'` EXISTS BECAUSE THE FIRST VERSION OF THIS FUNCTION RETURNED `null` FOR IT TOO,
 * and the gate caught it. The original list rendered no insight for a variance in
 * (10, 15] or in [-10, -10) — not an oversight, just a band nobody wrote copy for — so
 * collapsing that into the unmeasured `null` would have made the one value this function
 * exists to distinguish mean two different things. A reader of `advice === null` could no
 * longer tell "no measurement" from "measured and unremarkable", which is the exact
 * conflation the whole file is about, reintroduced in the fix.
 *
 * The render is unchanged: `'quiet'` matches no arm and prints nothing, as before.
 */
export type VarianceAdvice = 'over' | 'under' | 'within' | 'quiet';

export function varianceAdvice(variancePct: number | null): VarianceAdvice | null {
  if (variancePct === null) return null;
  if (variancePct > 15) return 'over';
  if (variancePct < -10) return 'under';
  if (Math.abs(variancePct) <= 10) return 'within';
  return 'quiet';
}

/**
 * Why there is no spend figure, in the server's own words where it has them.
 *
 * `null` means spend WAS measured. The three non-null arms are ordered by what the reader
 * can do about them, and the degrade arm prefers `cost.note` — a paraphrase of a backend
 * reason is how a surface stops reporting which AWS call failed.
 */
export function spendAbsenceReason(cost: AwsCostSummary | null, loading: boolean): string | null {
  if (measuredCostSummary(cost) !== null) return null;
  if (loading) return 'Reading AWS Cost Explorer…';
  if (cost === null) {
    return 'The Cost Explorer read did not answer, so actual spend is unknown rather than zero. '
      + 'No variance can be computed against the approved budgets below.';
  }
  return cost.note
    ?? 'Cost Explorer reported that it could not measure spend for this window, so actual '
      + 'spend is unknown rather than zero.';
}

/**
 * Aggregates annual costs from a business case's cost model (Year 1-3)
 * Returns monthly average for the current fiscal year estimate.
 */
function extractAnnualBudget(bc: BusinessCase): number {
  const costs = bc.costs;
  if (!costs) return 0;

  // Sum Year 1 costs (operating year) across all line items
  let year1Total = 0;

  // Initial costs (usually Year 0 capital)
  for (const item of costs.initial || []) {
    year1Total += item.year_1 || 0;
  }

  // Operating costs
  for (const item of costs.operating || []) {
    year1Total += item.year_1 || 0;
  }

  // Staffing costs
  for (const item of costs.staffing || []) {
    year1Total += item.year_1 || 0;
  }

  return year1Total;
}

export default function BudgetVariance() {
  const [loading, setLoading] = useState(true);
  const [businessCases, setBusinessCases] = useState<BusinessCase[]>([]);
  const [costSummary, setCostSummary] = useState<AwsCostSummary | null>(null);

  // Fetch data from both sources
  useEffect(() => {
    let cancelled = false;

    const fetchData = async () => {
      const [bcRes, costRes] = await Promise.allSettled([
        businessCasesApi.list(),
        governCostApi.summary(6, false),
      ]);

      if (cancelled) return;

      if (bcRes.status === 'fulfilled') {
        // Filter to approved/active business cases
        setBusinessCases(bcRes.value.filter(bc =>
          bc.status === 'Approved' || bc.status === 'Review'
        ));
      }

      if (costRes.status === 'fulfilled') {
        setCostSummary(costRes.value);
      }

      setLoading(false);
    };

    fetchData();
    return () => { cancelled = true; };
  }, []);

  // Compute budget vs actual comparisons
  const { summaryRows, monthlyData, totals, hasLiveSpend, hasBudgets } = useMemo(() => {
    const rows: BudgetVsActualRow[] = [];
    let totalBudgeted = 0;

    // Extract budgeted amounts from business cases
    for (const bc of businessCases) {
      const annualBudget = extractAnnualBudget(bc);
      if (annualBudget > 0) {
        // For 6-month view, divide annual by 2
        const budgetedHalf = annualBudget / 2;
        totalBudgeted += budgetedHalf;

        rows.push({
          name: bc.name,
          // `null`, NOT 0. This used to be a literal 0 with the comment "Will be
          // allocated proportionally" — and when the allocation did not run (no measured
          // spend, or no budget denominator) the 0 survived to the screen as a measured
          // "spent nothing" beside a real approved budget.
          actual: null,
          variance: null,
          variancePct: null,
          budgeted: budgetedHalf,
          source: 'business-case',
        });
      }
    }

    // ACTUAL SPEND, FROM A READ THAT SUCCEEDED OR NOT AT ALL.
    //
    // This was `costSummary?.total || 0`. Both of that expression's fallbacks are wrong
    // here: an absent response and a server degrade each produced a confident 0, and `||`
    // additionally rewrote a genuinely measured `0` into the same value, so the three
    // states were indistinguishable downstream. `measuredCostSummary` keeps a measured
    // zero (it tests `live`, not the number) and returns null for the other two.
    const measured = measuredCostSummary(costSummary);
    const actualSpend = measured !== null ? measured.total : null;

    // Allocate actual spend proportionally across budget items
    if (actualSpend !== null && rows.length > 0 && totalBudgeted > 0) {
      for (const row of rows) {
        const proportion = row.budgeted / totalBudgeted;
        row.actual = actualSpend * proportion;
        row.variance = row.actual - row.budgeted;
        row.variancePct = row.budgeted > 0 ? (row.variance / row.budgeted) * 100 : null;
      }
    }

    // Build monthly comparison data. Sourced from the MEASURED summary: a degraded
    // response plots nothing rather than a flat zero series under a budget line, which
    // would draw the same -100% story as a chart.
    const monthly: MonthlyComparison[] = [];
    const byMonth = measured?.by_month ?? [];

    // Assume linear budget distribution across months
    const monthlyBudget = totalBudgeted / Math.max(byMonth.length, 6);

    for (const m of byMonth) {
      const monthLabel = new Date(m.month + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
      monthly.push({
        month: monthLabel,
        budgeted: monthlyBudget,
        actual: m.amount,
        variance: m.amount - monthlyBudget,
      });
    }

    return {
      summaryRows: rows,
      monthlyData: monthly,
      totals: varianceTotals(totalBudgeted, actualSpend),
      hasLiveSpend: measured !== null,
      hasBudgets: businessCases.length > 0,
    };
  }, [businessCases, costSummary]);

  // Determine variance status for styling. `muted` when there is no percentage — see
  // `varianceVariant`: the colour is withheld with the number.
  const varianceStatus = useMemo(() => varianceVariant(totals.variancePct), [totals.variancePct]);

  /** Why there is no actual-spend figure, or null when there is one. */
  const spendAbsence = spendAbsenceReason(costSummary, loading);
  const advice = varianceAdvice(totals.variancePct);

  if (loading) {
    return (
      <div className="h-64 flex items-center justify-center text-sm text-slate-400">
        Loading budget vs actual data...
      </div>
    );
  }

  // No data state
  if (!hasBudgets && !hasLiveSpend) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-6 shadow-sm">
        <div className="flex items-center gap-2 mb-4">
          <h2 className="text-sm font-semibold text-slate-900">Budget vs Actual</h2>
          <MockDataBadge integration="Requires approved business cases + Cost Explorer" />
        </div>
        <div className="flex items-start gap-3 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
          <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
          <div>
            <div className="font-medium text-slate-600">No budget comparison available</div>
            <div className="text-[11px] mt-1 space-y-1">
              <p>To enable budget vs actual tracking:</p>
              <ul className="list-disc ml-4 space-y-0.5">
                <li>Create and approve business cases in Plan with cost models</li>
                <li>Connect AWS Cost Explorer for actual spend data</li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-900">Budget vs Actual</h2>
          {/* THREE STATES, AND ONLY ONE OF THEM GETS A BADGE OF EITHER KIND.
            *
            * `live` is passed explicitly rather than using a bare `<LiveDataBadge />`:
            * a bare tag renders the green pill unconditionally and its honesty rests
            * entirely on the surrounding ternary, so a later refactor turns it into a
            * false claim silently.
            *
            * `costSummary === null` is a CLIENT-side failure and gets no badge at all —
            * neither Live nor Demo is a statement anyone is entitled to make about a
            * response that never arrived. `live: false` is a statement the SERVER made,
            * so it earns the Demo badge and its note is rendered below. */}
          {hasLiveSpend ? (
            <LiveDataBadge live source="AWS Cost Explorer" />
          ) : costSummary !== null ? (
            <MockDataBadge integration="Connect Cost Explorer for live spend" />
          ) : null}
          <span className="text-[11px] text-slate-400">
            Plan business cases vs AWS spend
          </span>
        </div>
      </div>

      {/* THE SERVER'S OWN REASON, RENDERED. Not a paraphrase: a paraphrase is how a
          surface stops reporting which AWS call failed, and `note` is the only field that
          carries it. Placed above the tiles because it qualifies every one of them that
          needs an actual. */}
      {spendAbsence !== null && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3 text-[11px] text-amber-900">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-px flex-shrink-0 text-amber-500" />
          <span>
            <span className="font-semibold">Actual spend was not measured.</span>{' '}
            {spendAbsence}
          </span>
        </div>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCard
          label="Total Budgeted"
          value={usd(totals.budgeted)}
          sub="6-month period"
          variant="info"
        />
        {/* `$0` HERE WAS THE FABRICATION'S FIRST APPEARANCE. The old tile rendered
            `usd(totals.actual)` with a sub-line of "No live data" — a Demo-ish hint
            beside a confident dollar amount, which is exactly the shape this repo's rule
            forbids: a badge qualifies provenance, it does not stop $0 reading as
            "nothing was spent". */}
        <StatCard
          label="Actual Spend"
          value={totals.actual === null ? NOT_MEASURED : usd(totals.actual)}
          sub={totals.actual === null
            ? <NotMeasuredChip title="Cost Explorer did not report spend for this window. The tile shows an em dash rather than $0, because a failed read and a zero bill are different facts and only one of them can be acted on." />
            : 'Cost Explorer'}
          variant={totals.actual === null ? 'muted' : 'default'}
        />
        {/* The ICON is withheld too. An emerald down-arrow is read before any text on the
            card, and on an unmeasured read it pointed at the entire approved budget. */}
        <StatCard
          label="Variance"
          value={totals.variance === null ? NOT_MEASURED : usd(Math.abs(totals.variance))}
          sub={totals.variance === null
            ? 'needs a measured actual'
            : totals.variance >= 0 ? 'Over budget' : 'Under budget'}
          variant={varianceStatus}
          icon={totals.variance === null ? (
            <Icon name="minus-circle" className="w-4 h-4 text-slate-400" />
          ) : totals.variance >= 0 ? (
            <Icon name="arrow-trending-up" className="w-4 h-4 text-rose-500" />
          ) : (
            <Icon name="arrow-down" className="w-4 h-4 text-emerald-500" />
          )}
        />
        {/* -100.0% / "Within tolerance" was the headline. Two separate fabrications on
            one tile: the percentage itself, and a verdict ON that percentage. */}
        <StatCard
          label="Variance %"
          value={totals.variancePct === null ? NOT_MEASURED : pct(totals.variancePct)}
          sub={totals.variancePct === null
            ? (hasLiveSpend ? 'no approved budget to compare against' : 'needs a measured actual')
            : totals.variancePct > 10 ? 'Review required' : 'Within tolerance'}
          variant={varianceStatus}
        />
      </div>

      {/* Main visualization */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Monthly trend comparison */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="text-xs font-semibold text-slate-700 mb-3">Monthly Budget vs Actual</div>
          {monthlyData.length > 0 ? (
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={monthlyData} margin={{ left: 0, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="month" tick={{ fill: '#94a3b8', fontSize: 10 }} />
                <YAxis tick={{ fill: '#94a3b8', fontSize: 10 }} tickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`} />
                <Tooltip
                  contentStyle={tooltipStyle}
                  formatter={((v: number, name: string) => [usd(v), name === 'budgeted' ? 'Budget' : 'Actual']) as Formatter<ValueType, NameType>}
                />
                <Legend wrapperStyle={{ fontSize: '10px' }} />
                <Bar dataKey="budgeted" name="Budget" fill="#94a3b8" radius={[4, 4, 0, 0]} />
                <Bar dataKey="actual" name="Actual" fill="#6366f1" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[220px] flex items-center justify-center text-[11px] text-slate-400">
              No monthly data available
            </div>
          )}
        </div>

        {/* Variance trend */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="text-xs font-semibold text-slate-700 mb-3">Variance Trend</div>
          {monthlyData.length > 0 ? (
            <ResponsiveContainer width="100%" height={220}>
              <LineChart data={monthlyData} margin={{ left: 0, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="month" tick={{ fill: '#94a3b8', fontSize: 10 }} />
                <YAxis tick={{ fill: '#94a3b8', fontSize: 10 }} tickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`} />
                <Tooltip
                  contentStyle={tooltipStyle}
                  formatter={((v: number) => [usd(v), 'Variance']) as Formatter<ValueType, NameType>}
                />
                <ReferenceLine y={0} stroke="#94a3b8" strokeDasharray="3 3" />
                <Line
                  type="monotone"
                  dataKey="variance"
                  stroke="#f59e0b"
                  strokeWidth={2}
                  dot={{ fill: '#f59e0b', r: 4 }}
                  activeDot={{ r: 6 }}
                />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[220px] flex items-center justify-center text-[11px] text-slate-400">
              No variance data available
            </div>
          )}
        </div>
      </div>

      {/* Business case breakdown */}
      {summaryRows.length > 0 && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <div className="text-xs font-semibold text-slate-700">Budget by Business Case</div>
            <span className="text-[10px] text-slate-400">{summaryRows.length} approved case{summaryRows.length !== 1 ? 's' : ''}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead>
                <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left border-b border-slate-100">
                  <th scope="col" className="pb-2 font-medium">Business Case</th>
                  <th scope="col" className="pb-2 font-medium text-right">Budgeted</th>
                  <th scope="col" className="pb-2 font-medium text-right">Actual (est.)</th>
                  <th scope="col" className="pb-2 font-medium text-right">Variance</th>
                  <th scope="col" className="pb-2 font-medium text-right">Var %</th>
                </tr>
              </thead>
              <tbody>
                {summaryRows.map((row, i) => (
                  <tr key={row.name} className={i > 0 ? 'border-t border-slate-50' : ''}>
                    <td className="py-2 pr-4">
                      <span className="font-medium text-slate-800">{row.name}</span>
                    </td>
                    <td className="py-2 text-right tabular-nums text-slate-600">{usd(row.budgeted)}</td>
                    {/* An em dash and NO colour on every cell that needs an actual. The
                        old cells read `usd(row.actual)` over a 0 the allocation never
                        wrote, and `row.variance < 0` then painted the whole column
                        emerald — a per-case under-budget story for cases whose spend was
                        never measured. */}
                    <td className="py-2 text-right tabular-nums text-slate-600">
                      {row.actual === null
                        ? <span className="text-slate-400" title="Actual spend was not measured; see the notice above.">{NOT_MEASURED}</span>
                        : usd(row.actual)}
                    </td>
                    <td className={`py-2 text-right tabular-nums font-medium ${
                      row.variance === null ? 'text-slate-400'
                        : row.variance > 0 ? 'text-rose-600'
                        : row.variance < 0 ? 'text-emerald-600' : 'text-slate-400'
                    }`}>
                      {row.variance === null
                        ? NOT_MEASURED
                        : `${row.variance >= 0 ? '+' : ''}${usd(row.variance)}`}
                    </td>
                    <td className={`py-2 text-right tabular-nums font-medium ${
                      row.variancePct === null ? 'text-slate-400'
                        : row.variancePct > 10 ? 'text-rose-600'
                        : row.variancePct < -5 ? 'text-emerald-600' : 'text-slate-400'
                    }`}>
                      {row.variancePct === null ? NOT_MEASURED : pct(row.variancePct)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-slate-200 font-semibold">
                  <td className="py-2 text-slate-700">Total</td>
                  <td className="py-2 text-right tabular-nums text-slate-700">{usd(totals.budgeted)}</td>
                  <td className="py-2 text-right tabular-nums text-slate-700">
                    {totals.actual === null ? <span className="text-slate-400">{NOT_MEASURED}</span> : usd(totals.actual)}
                  </td>
                  <td className={`py-2 text-right tabular-nums ${
                    totals.variance === null ? 'text-slate-400'
                      : totals.variance > 0 ? 'text-rose-600'
                      : totals.variance < 0 ? 'text-emerald-600' : 'text-slate-700'
                  }`}>
                    {totals.variance === null
                      ? NOT_MEASURED
                      : `${totals.variance >= 0 ? '+' : ''}${usd(totals.variance)}`}
                  </td>
                  <td className={`py-2 text-right tabular-nums ${
                    totals.variancePct === null ? 'text-slate-400'
                      : totals.variancePct > 10 ? 'text-rose-600'
                      : totals.variancePct < -5 ? 'text-emerald-600' : 'text-slate-700'
                  }`}>
                    {totals.variancePct === null ? NOT_MEASURED : pct(totals.variancePct)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-[10px] text-slate-400 mt-3">
            Actual spend is allocated proportionally across business cases. For precise attribution, use cost-allocation tags.
          </p>
        </div>
      )}

      {/* Insights */}
      <div className="bg-gradient-to-r from-slate-50 to-white rounded-xl border border-slate-200/60 p-4 shadow-sm">
        <div className="text-xs font-semibold text-slate-700 mb-2">Insights</div>
        {/* EVERY RECOMMENDATION HERE IS GATED ON `advice`, WHICH IS null WHENEVER THE
            VARIANCE IS UNMEASURED.

            The sharpest instance of this whole defect class lived in this list: "Spend is
            100% under budget. Consider reallocating unused capacity." rendered for ANY
            non-zero budget whenever the Cost Explorer read failed, because
            `variancePct < -10` is satisfied by the fabricated -100. That is not a number
            a reader can misinterpret — it is an instruction to move money, derived from a
            read that did not happen.

            The three `advice` arms are mutually exclusive by construction (see
            `varianceAdvice`), so the "within 10%" line can no longer co-render with an
            over/under one. The two ACTIONABLE-ABSENCE lines below are NOT advice about
            spend and stay ungated: they tell the reader how to make the measurement
            exist, which is exactly what should be offered when it does not. */}
        <ul className="text-[11px] text-slate-600 space-y-1.5">
          {advice === 'over' && totals.variancePct !== null && (
            <li className="flex items-start gap-2">
              <span className="text-rose-500 mt-0.5">*</span>
              <span>Spend is {totals.variancePct.toFixed(0)}% over budget. Review high-cost services in the Dashboard tab.</span>
            </li>
          )}
          {advice === 'under' && totals.variancePct !== null && (
            <li className="flex items-start gap-2">
              <span className="text-emerald-500 mt-0.5">*</span>
              <span>Spend is {Math.abs(totals.variancePct).toFixed(0)}% under budget. Consider reallocating unused capacity.</span>
            </li>
          )}
          {advice === 'within' && hasLiveSpend && hasBudgets && (
            <li className="flex items-start gap-2">
              <span className="text-emerald-500 mt-0.5">*</span>
              <span>Spend is within 10% of budget. Good financial governance posture.</span>
            </li>
          )}
          {!hasLiveSpend && (
            <li className="flex items-start gap-2">
              <span className="text-amber-500 mt-0.5">*</span>
              <span>Connect AWS Cost Explorer for real-time spend tracking and accurate variance analysis. No variance is stated above because none was measured.</span>
            </li>
          )}
          {businessCases.length === 0 && (
            <li className="flex items-start gap-2">
              <span className="text-amber-500 mt-0.5">*</span>
              <span>Create approved business cases in Plan to establish budgets for tracking.</span>
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}
