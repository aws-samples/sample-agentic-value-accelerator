/**
 * MetricsTable — shared renderer for a list of ComputedMetrics (expected vs
 * actual + RAG). PROPOSED (see metricContract.ts). Used by the Model, Audit and
 * Data Governance metric panels so expected-vs-actual + RAG render identically
 * everywhere. (FinOps renders its own table — see FinopsMetricsPanel for why.)
 *
 * ── THE COLUMN HEADED "Target" DID NOT PRINT `m.target` ───────────────────────────────
 * It printed `m.expected` under a header reading "Target". metricContract.ts defines the
 * two as different things — `expected` is "plan/target baseline for the period",
 * `target` is the "aspirational/threshold target" — and they genuinely differ on three
 * rows in this module: `audit.mttr` (expected = the MTTR threshold, target = 60% of it,
 * and AuditMetricsPanel is one of this table's callers), plus `finops.investment-pct`
 * (0.05 vs 0.035) and `finops.cost-per-task` (0.12 vs 0.10).
 *
 * THE HEADER IS NOW "Expected", not the cell changed to `m.target`, and that direction is
 * deliberate. `variance` and `variancePct` — and therefore the Status chip — are computed
 * against `expected` (metricContract.computeVariance). Printing `target` beside a
 * Variance derived from `expected` would leave a row where Actual − Target ≠ Variance:
 * three mutually inconsistent numbers the reader cannot reconcile, which is a worse
 * failure than a mislabelled column. Renaming makes the header name exactly what the
 * cell holds AND exactly what the two columns to its right are measured from.
 *
 * The aspirational target is not discarded: where `m.target` exists and differs from
 * `m.expected` the cell discloses it on hover, so the two concepts are separated without
 * a sixth column that would be a duplicate of this one for every row the other two
 * callers pass (dataMetrics and modelMetrics both set `target: d.expected`).
 */
import { RAG_META, formatMetricValue as fmt, type ComputedMetric } from './metricContract';

/**
 * Hover text for the Expected cell. Non-null ONLY when there is a genuinely different
 * committed target to disclose — a tooltip restating the visible number teaches nothing.
 */
export function expectedTitle(m: ComputedMetric): string | undefined {
  if (m.target == null || m.expected == null || m.target === m.expected) return undefined;
  return (
    `Expected ${fmt(m.expected, m.unit)} is the plan baseline for the period, and is what `
    + `Variance and Status are measured against. The committed target is `
    + `${fmt(m.target, m.unit)}.`
  );
}

export default function MetricsTable({
  metrics,
  groupBy,
}: {
  metrics: (ComputedMetric & { category?: string })[];
  groupBy?: boolean;
}) {
  const rows = metrics;
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-[10px] text-slate-500 uppercase tracking-wide bg-slate-50/50">
            <th scope="col" className="py-2 px-5 text-left font-medium">Metric</th>
            {groupBy && <th scope="col" className="py-2 px-2 text-left font-medium">Category</th>}
            <th scope="col" className="py-2 px-2 text-center font-medium">Expected</th>
            <th scope="col" className="py-2 px-2 text-center font-medium">Actual</th>
            <th scope="col" className="py-2 px-2 text-center font-medium">Variance</th>
            <th scope="col" className="py-2 px-3 text-center font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(m => (
            <tr key={m.id} className="border-t border-slate-100">
              <td className="py-2 px-5 font-medium text-slate-700">{m.label}</td>
              {groupBy && <td className="py-2 px-2 text-[10px] text-slate-500">{m.category ?? '—'}</td>}
              <td
                className="py-2 px-2 text-center tabular-nums text-slate-500"
                title={expectedTitle(m)}
              >
                {fmt(m.expected, m.unit)}
              </td>
              <td className="py-2 px-2 text-center tabular-nums font-semibold text-slate-800">{fmt(m.actual, m.unit)}</td>
              <td className="py-2 px-2 text-center tabular-nums text-slate-500">
                {m.variancePct == null ? '—' : `${m.variancePct > 0 ? '+' : ''}${Math.round(m.variancePct * 1000) / 10}%`}
              </td>
              <td className="py-2 px-3 text-center">
                <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${RAG_META[m.rag].badge}`}>{RAG_META[m.rag].label}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
