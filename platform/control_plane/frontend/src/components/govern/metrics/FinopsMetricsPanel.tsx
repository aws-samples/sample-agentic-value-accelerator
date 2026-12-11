/**
 * FinopsMetricsPanel — FinOps's operational-cost contribution to the shared
 * metric contract. PROPOSED (see metricContract.ts).
 *
 * FinOps owns operational cost/efficiency; the executive scorecard reads the
 * Cost Reduction headline. Investment-appraisal financials (NPV/IRR/DCF) stay
 * in Plan and are not shown here.
 *
 * ── WHAT BACKS EACH NUMBER ────────────────────────────────────────────────────────────
 * Not one of the seven `actual`s in finopsMetrics.ts is measured; they are literals in a
 * TS array, and that file says so itself. This panel sits on the page a CFO reads, so it
 * published the most quotable fake numbers in the module — "Cost Reduction from AI 18%
 * (target 28%)", "Revenue Uplift 4%", "AI ROI 2.2x", "Cost per Successful Task $0.14".
 *
 * Audited against the live backend on 2026-10-23, row by row, asking what AWS could
 * actually measure:
 *
 *   Cost Reduction from AI      needs a pre-AI counterfactual baseline  → unmeasurable
 *   Revenue Uplift from AI      needs revenue attribution              → unmeasurable
 *   AI ROI ($ per $1)           needs a benefit figure                 → unmeasurable
 *   AI Investment as % Revenue  numerator IS measured, revenue is not   → unmeasurable
 *   Orchestration Cost Ratio    needs multi- vs single-agent split      → uninstrumented
 *   Cost per Successful Task    needs completions in the SAME window as spend; the only
 *                               denominator available is `/govern/models/invocations`
 *                               (334 invocations / 24h) against a MONTHLY Cost Explorer
 *                               figure, so the join does not hold         → not wired
 *   Infra Cost Efficiency YoY   needs 24 months; Cost Explorer here holds 6
 *                                                                         → unmeasurable
 *
 * So nothing in the contract is honestly wireable today, and the `actual` column stays
 * suppressed to an em dash for every row. But the panel no longer has to stand on
 * nothing: `/govern/cost/dashboard-summary` IS live (verified 2026-10-23,
 * `source: cost-explorer+budgets+agentcore`, `ai_mtd: 1572.94`,
 * `ai_last_month: 2520.68`), and AI spend month-to-date is the one real operational-cost
 * number a CFO can be handed here. It is now the first tile, badged off that payload's
 * OWN liveness flag, and it REPLACED a tile reading "Metrics Tracked — 7 · targets
 * defined", which was a count of rows in a TS array dressed as a KPI.
 *
 * Both figures on that tile are DIRECT field reads. The month-over-month percentage this
 * tile could compute is deliberately absent: a derived number may not be rendered under a
 * Live badge, and `mtd_change_pct` covers total spend, not the AI subset, so reusing it
 * here would be a different payload's number under this one's label.
 *
 * ── SELF-LABELLING AT THE NUMBER ──────────────────────────────────────────────────────
 * The seeded TARGETS are still published, because a target is a real artefact somebody
 * committed to; a fabricated actual is a claim about the customer's business. But each one
 * now says so AT THE NUMBER rather than only under a header badge. A `MockDataBadge` in a
 * heading and a "0 of 7 measured" caption beside it did not stop the table printing seven
 * unlabelled figures in a column headed "Target" — the lesson being that a header badge
 * does not reach a cell.
 *
 * That is why this panel renders its own table instead of the shared `MetricsTable`:
 * `MetricsTable` has no hook for per-cell provenance (and, separately, prints
 * `m.expected` under a header that says "Target", which differs from `m.target` on two
 * FinOps rows). It stays untouched for its Data Governance caller.
 *
 * Variance and RAG are derived from the actual, so they are suppressed with it: a variance
 * against an invented actual is an invented variance, and an "On Track" chip on top of it
 * is the worst of the three. The suppression is deliberately HERE and not in
 * finopsMetrics.ts — see the long comment on FINOPS_DEFS for why nulling the contract
 * would flip the Command Center's board verdict to a false "GO".
 */
import StatCard from '../StatCard';
import { MockDataBadge, ProvenanceBadge } from '../DataSourceIndicator';
import { finopsRows, costEfficiencyHeadline } from './finopsMetrics';
import { RAG_META, formatMetricValue as fmt } from './metricContract';
import {
  aiSpendTile,
  measuredActualCount,
  onTrackCount,
  suppressUnmeasuredActuals,
  type CostRead,
  type AiSpendSummary,
} from '../finopsHonestyDerive';

/** What would have to be wired for these actuals to become measurements. */
const FINOPS_INTEGRATION = 'Cost-center analysis / revenue attribution (not wired)';

/** Em dash for a value that was never measured. Same glyph the rest of Govern uses. */
const NOT_MEASURED = '—';

const usd = (n: number) => `$${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;

/**
 * A seeded planning figure, labelled where it is rendered.
 *
 * Slate with a dashed underline, never emerald: this is an unmeasured value, and the
 * module's rule is that unmeasured is slate or dashed and a gap is amber. Green is
 * reserved for something somebody measured.
 */
function PlanTarget({ value }: { value: string }) {
  return (
    <span
      className="text-slate-500 border-b border-dashed border-slate-300 cursor-help"
      title="Plan target from the enterprise metrics workbook — a committed planning figure, not a measurement of this account."
    >
      {value}
    </span>
  );
}

export default function FinopsMetricsPanel({
  aiSpend,
}: {
  /**
   * The `/govern/cost/dashboard-summary` read, passed down from FinOps rather than
   * re-fetched. The WHOLE hook result travels (`loading`/`data`/`live`) so this panel
   * badges the tile off that payload's own flag — never off the page's, and never off
   * the metric contract's, which measures nothing.
   */
  aiSpend: CostRead<AiSpendSummary>;
}) {
  const rows = finopsRows();
  const headline = costEfficiencyHeadline(rows);

  // Strip every unmeasured actual (and its derived variance/RAG) BEFORE the table sees
  // it, so there is no code path on which a cell can render an invented figure.
  // `rag: 'na'` renders as the existing "No Data" chip. Not memoised: the rows themselves
  // are rebuilt from literals on every render, so a memo keyed on them would never hit.
  const displayRows = suppressUnmeasuredActuals(rows);
  const measured = measuredActualCount(rows);
  // `number | null`. Null when nothing is measured, so "0 on track" — a verdict nobody
  // computed — has no way to reach the tile.
  const onTrack = onTrackCount(displayRows);

  const spend = aiSpendTile(aiSpend);

  return (
    <div className="space-y-4 mt-6">
      <div className="flex items-center gap-2 flex-wrap">
        <h3 className="text-sm font-semibold text-slate-900">Cost &amp; Efficiency Metrics</h3>
        <MockDataBadge integration={FINOPS_INTEGRATION} />
        {/* Was "shared scorecard feed" — the name of a feed that does not exist. */}
        <span
          className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 cursor-help"
          title="These are the target/plan values from the enterprise metrics workbook. They are planning artefacts, not a data feed."
        >
          illustrative targets
        </span>
      </div>
      <p className="text-[11px] text-slate-500 max-w-3xl">
        FinOps owns operational cost &amp; efficiency; the executive scorecard reads Cost Reduction from AI.
        The <span className="font-medium text-slate-600">targets</span> below come from the enterprise metrics
        workbook and reconcile with Plan's financial sheet. The{' '}
        <span className="font-medium text-slate-600">actuals are not measured</span> —{' '}
        {measured} of {rows.length} are wired to a source, so the rest render as{' '}
        {NOT_MEASURED} rather than a figure. Wiring needed: {FINOPS_INTEGRATION}.
        Measured AI spend is shown separately below, from Cost Explorer.
        Investment-appraisal metrics (NPV, IRR, payback) remain in Plan's business case.
      </p>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {/* The one MEASURED tile on this panel. Four arms, and only `measured` prints a
            figure — a pending or rejected read renders an em dash, so a dead Cost
            Explorer read can never be mistaken for an account that spent nothing. */}
        <StatCard
          label="AI Spend (month to date)"
          value={spend.mtd == null ? NOT_MEASURED : usd(spend.mtd)}
          variant={spend.state === 'measured' ? 'info' : 'muted'}
          icon={
            <ProvenanceBadge
              loading={spend.state === 'pending'}
              live={spend.state === 'measured'}
              source="AWS Cost Explorer"
              integration="Connect AWS Cost Explorer"
            />
          }
          sub={
            spend.state === 'pending'
              ? 'reading Cost Explorer…'
              : spend.state === 'unmeasured'
                ? 'read did not answer — not $0'
                : spend.lastMonth == null
                  ? 'Bedrock + AgentCore, this month'
                  : `${usd(spend.lastMonth)} last month`
          }
        />
        {/* Headline: em dash unless the row is actually measured. The target stays in
            the sub-line, because that part IS a real commitment — and it says so. */}
        <StatCard
          label="Cost Reduction from AI"
          value={headline.actualMeasured && headline.actual != null
            ? `${Math.round(headline.actual * 1000) / 10}%`
            : NOT_MEASURED}
          variant="muted"
          sub={
            <>
              target <PlanTarget value={`${Math.round((headline.target ?? 0) * 100)}%`} />
              {headline.actualMeasured ? '' : ' · actual not measured'}
            </>
          }
        />
        <StatCard
          label="Actuals Measured"
          value={`${measured} of ${rows.length}`}
          variant="muted"
          sub="wired to a live source"
        />
        {/* "On Track" / "Off Track" counts used to be derived from the fabricated
            actuals. With no measured actual there is no on/off-track answer, and a
            rendered "0 off track" would read as an all-clear nobody computed. */}
        <StatCard
          label="On Track"
          value={onTrack == null ? NOT_MEASURED : onTrack}
          variant="muted"
          sub={onTrack == null ? 'needs a measured actual' : `of ${measured} measured`}
        />
      </div>

      {/* Local table rather than the shared MetricsTable — see the header comment. Every
          seeded cell carries its own provenance, and the Target and Plan Baseline columns
          are separated instead of one standing in for the other. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[10px] text-slate-500 uppercase tracking-wide bg-slate-50/50">
              <th scope="col" className="py-2 px-5 text-left font-medium">Metric</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Plan baseline</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Target</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Actual</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Variance</th>
              <th scope="col" className="py-2 px-3 text-center font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {displayRows.map(m => (
              <tr key={m.id} className="border-t border-slate-100">
                <td className="py-2 px-5 font-medium text-slate-700">{m.label}</td>
                <td className="py-2 px-2 text-center tabular-nums">
                  <PlanTarget value={fmt(m.expected, m.unit)} />
                </td>
                <td className="py-2 px-2 text-center tabular-nums">
                  <PlanTarget value={fmt(m.target, m.unit)} />
                </td>
                {/* `m.actual` is null for every unmeasured row — suppressed upstream, so
                    this cell has nothing to print even if someone changes the flag. */}
                <td className="py-2 px-2 text-center tabular-nums font-semibold text-slate-800">
                  {m.actual == null ? (
                    <span
                      className="text-slate-300 cursor-help"
                      title={`Not measured. Would require: ${m.source ?? FINOPS_INTEGRATION}. Not zero, and not the plan baseline.`}
                    >
                      {NOT_MEASURED}
                    </span>
                  ) : (
                    fmt(m.actual, m.unit)
                  )}
                </td>
                <td className="py-2 px-2 text-center tabular-nums text-slate-500">
                  {m.variancePct == null
                    ? NOT_MEASURED
                    : `${m.variancePct > 0 ? '+' : ''}${Math.round(m.variancePct * 1000) / 10}%`}
                </td>
                <td className="py-2 px-3 text-center">
                  <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${RAG_META[m.rag].badge}`}>
                    {RAG_META[m.rag].label}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
