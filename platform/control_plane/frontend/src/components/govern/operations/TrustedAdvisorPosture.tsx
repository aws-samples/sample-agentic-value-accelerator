/**
 * AWS account posture - Trusted Advisor.
 *
 * WHY THIS FILE EXISTS (re-homed 2026-10-26)
 * ------------------------------------------
 * This was a section inside `OpsOverview.tsx`, and it was the SOLE renderer of the
 * Trusted Advisor feed: 639 checks measured account-wide through
 * `support:DescribeTrustedAdvisorChecks` + `DescribeTrustedAdvisorCheckSummaries`. When
 * OpsOverview was deleted as unmounted dead code, `governTrustedAdvisorApi` and
 * `total_checks` were left with ZERO consumers - one of the richest genuinely-measured
 * numbers in the platform had no surface at all. Deleting the page was still correct; not
 * checking what it uniquely rendered was not. Extracted here verbatim rather than
 * rewritten, so none of its honesty reasoning is lost in a retype.
 *
 * It is mounted in the EXECUTIVE workspace. Trusted Advisor is a posture summary about the
 * AWS ACCOUNT, not an operator action queue: its findings have no owner, no severity and
 * no resolution time, so they cannot be worked from the operator console the way an
 * incident or an alarm can.
 *
 * THE RULES THIS COMPONENT KEEPS, all of which predate the move
 * ------------------------------------------------------------
 *  - `live` is read BEFORE any count. Every degrade path on this endpoint
 *    (SubscriptionRequiredException on Basic/Developer Support, AccessDenied on the two
 *    `support:` actions, network) returns the SAME shape with every count at its 0
 *    default. Rendering those tiles would turn "AWS will not let us look" into
 *    "639 checks, all clear", so the counts are withheld entirely and the backend's own
 *    setup guidance is rendered instead.
 *  - FOUR status buckets, never three. `not_available` is its own bucket and is never
 *    folded into OK - it is over a third of the population on this account.
 *  - No single "posture %" tile, because no one percentage over a population that is a
 *    third unevaluated would be honest.
 *  - `resolved` is SUMMED from ok+warning+error, not computed as `total - not_available`,
 *    so any status AWS returns that this rollup does not name cannot be silently absorbed
 *    into a denominator.
 *  - Check NAMES only. The endpoint deliberately never returns flagged resource
 *    identifiers, so nothing here can leak an ARN or an account id.
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts';
import { governTrustedAdvisorApi, type TrustedAdvisorSummary } from '../../../api/client';
import { LiveDataBadge } from '../DataSourceIndicator';
import { MiniStatCard } from '../StatCard';
import { SetupGuidanceCard } from '../SetupGuidanceCard';
import { NotMeasuredChip, NOT_MEASURED } from '../KpiProvenance';
import LiveHeader from '../LiveHeader';
import { Icon } from '../icons';
import { tooltipStyle } from '../data/dataGovernanceData';

function useTrustedAdvisorSummary() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<TrustedAdvisorSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const refetch = useCallback(() => {
    setLoading(true);
    setError(null);
    governTrustedAdvisorApi
      .summary()
      .then((result) => {
        if (!mountedRef.current) return;
        setData(result);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        setData(null);
        setError(err instanceof Error ? err.message : 'Unknown error');
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    refetch();
    return () => {
      mountedRef.current = false;
    };
  }, [refetch]);

  return { loading, data, error, live: Boolean(data?.live), refetch };
}

/**
 * Status palette. `not_available` is slate on purpose and must stay slate: it is neither a
 * pass nor a failure, and any colour that reads as either turns an unknown into a verdict.
 */
const TA_STATUS_META = [
  { key: 'ok' as const, label: 'OK', color: '#10b981' },
  { key: 'warning' as const, label: 'Warning', color: '#f59e0b' },
  { key: 'error' as const, label: 'Error', color: '#ef4444' },
  { key: 'not_available' as const, label: 'Not available', color: '#cbd5e1' },
];

const TA_CATEGORY_HINT: Record<string, string> = {
  cost_optimizing: 'Idle / underused resources and commitment coverage. The spend workflow lives in Govern → FinOps.',
  security: 'Account-wide security configuration checks — the largest category on this account.',
  fault_tolerance: 'Redundancy, backups and recovery posture.',
  performance: 'Throughput and configuration limits that throttle workloads.',
  service_limits: 'Quota headroom. A check here goes to warning as usage approaches the quota.',
  operational_excellence: 'Logging, tagging and operational hygiene.',
};

const usd0 = (n: number) => `$${Math.round(n).toLocaleString()}`;

/** Card chrome shared by every branch, so the section reads identically in all five states. */
function TrustedAdvisorShell({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2.5">
          <div className="p-1.5 rounded-lg bg-sky-50 border border-sky-100">
            <Icon name="clipboard-document-check" className="w-4 h-4 text-sky-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">AWS account posture &middot; Trusted Advisor</h3>
            <p className="text-xs text-slate-500">
              AWS's own checks across cost, security, fault tolerance, performance, service
              limits and operational excellence &mdash; account-wide, not region-scoped.
            </p>
          </div>
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

/**
 * The standing scope note, rendered in every populated branch. This panel sits beside AVA's
 * own fleet-health and incident surfaces, and a Trusted Advisor `error` is a configuration
 * finding about an AWS resource — not an agent incident, not an outage, and not something
 * that belongs in an MTTR denominator.
 */
function NotAnAgentPostureClaim() {
  return (
    <div className="mt-4 flex items-start gap-2 text-[11px] text-slate-500 border-t border-slate-200/70 pt-3">
      <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
      <span>
        These are checks about the <strong className="font-semibold">AWS account</strong>, not
        about the agent fleet. A Trusted Advisor <em>error</em> is a configuration finding on
        a resource; it has no owner, no severity and no resolution time, so it is{' '}
        <strong className="font-semibold">not</strong> added to AVA's incident or alert totals
        and <strong className="font-semibold">not</strong> used in any MTTR denominator.{' '}
        <span className="inline-flex align-middle">
          <NotMeasuredChip title="Trusted Advisor checks carry no owner, severity or resolution time. Those fields do not exist on this feed — they are not values AVA failed to collect." />
        </span>
      </span>
    </div>
  );
}

function TrustedAdvisorSection() {
  const { loading, data, error, live, refetch } = useTrustedAdvisorSummary();

  // ── 1. Loading ──────────────────────────────────────────────────────────────
  if (loading && !data) {
    return (
      <TrustedAdvisorShell>
        <div className="animate-pulse space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-16 bg-slate-200 rounded-lg" />)}
          </div>
          <div className="h-48 bg-slate-200 rounded-lg" />
        </div>
      </TrustedAdvisorShell>
    );
  }

  // ── 2. AVA's own call did not complete ──────────────────────────────────────
  if (error || !data) {
    return (
      <TrustedAdvisorShell right={<LiveDataBadge source="AWS Trusted Advisor" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">Trusted Advisor could not be read.</p>
            <p className="text-slate-500">
              <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">GET /govern/trusted-advisor/summary</code>{' '}
              did not return a result{error ? `: ${error}` : '.'}
            </p>
            <p className="text-slate-500">
              No check count is shown, because none was measured. This is a failed read, not a
              clean account.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={refetch}
          className="mt-3 inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
        >
          <Icon name="arrow-path" className="w-3 h-3" />
          Retry
        </button>
      </TrustedAdvisorShell>
    );
  }

  // ── 3. AWS answered, but not with data: `live` is read BEFORE any count ─────
  // Every degrade path on this endpoint (SubscriptionRequiredException on Basic/Developer
  // Support, AccessDenied on the two support: actions, network) ships the SAME shape with
  // every count left at its 0 default. Rendering those tiles would turn "AWS will not let
  // us look" into "639 checks, all clear" — so the counts are withheld entirely and the
  // backend's own setup guidance is rendered instead.
  if (!live) {
    return (
      <TrustedAdvisorShell right={<LiveDataBadge source="AWS Trusted Advisor" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-amber-50/70 border border-amber-200">
          <Icon name="lock-closed" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
          <div className="text-xs space-y-1.5">
            <p className="font-medium text-amber-900">
              AVA cannot read this account's Trusted Advisor checks.
            </p>
            <p className="text-amber-800/80">
              The payload did not claim live data, so no check count, status split or savings
              figure is shown here. An unreadable Trusted Advisor is an entitlement or
              permission gap &mdash; it is not an all-clear, and deliberately not rendered as
              zero findings.
            </p>
            {data.note && <p className="text-amber-700/70 text-[11px]">{data.note}</p>}
          </div>
        </div>
        {data.setup_guidance && (
          <div className="mt-3">
            <SetupGuidanceCard guidance={data.setup_guidance} />
          </div>
        )}
        <NotAnAgentPostureClaim />
      </TrustedAdvisorShell>
    );
  }

  // ── 4. Live. Only now may a number be rendered. ─────────────────────────────

  // `not_available` keeps its own identity in every derivation below.
  //
  // `resolved` is summed from the three statuses that actually produced a verdict, NOT
  // computed as `total - not_available`: the subtraction would silently absorb any status
  // AWS returns that the backend's four-bucket rollup does not name, and quietly inflate
  // the denominator of every ratio on this card.
  const resolved = data.ok + data.warning + data.error;
  const statusAccounted = resolved + data.not_available;
  // Checks in the catalog for which no summary came back at all. Distinct from
  // `not_available`, which IS a summary that reports "no current result".
  const unsummarized = Math.max(0, data.total_checks - data.checks_evaluated);
  // Summaries whose status was none of the four the rollup names.
  const unclassified = Math.max(0, data.checks_evaluated - statusAccounted);

  const categories = (data.by_category ?? []).filter((c) => c.total_checks > 0);
  const chartData = categories.map((c) => ({
    name: c.label,
    OK: c.ok,
    Warning: c.warning,
    Error: c.error,
    'Not available': c.not_available,
  }));

  const cost = categories.find((c) => c.category === 'cost_optimizing');
  const topFlagged = data.top_flagged_checks ?? [];

  return (
    <TrustedAdvisorShell
      right={
        <div className="flex items-center gap-2">
          <LiveDataBadge
            source={data.source}
            live={live}
            detail="Real AWS Trusted Advisor check catalog + current check summaries, read through the global us-east-1 Support endpoint."
          />
          <button
            type="button"
            onClick={refetch}
            className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded transition-colors"
            title="Re-read AWS Trusted Advisor"
          >
            <Icon name="arrow-path" className="w-3.5 h-3.5" />
          </button>
        </div>
      }
    >
      <LiveHeader
        live={live}
        label="Live · AWS Trusted Advisor"
        caption="GET /govern/trusted-advisor/summary · DescribeTrustedAdvisorChecks + DescribeTrustedAdvisorCheckSummaries · account-wide via us-east-1"
      />

      {/* Status buckets. Four tiles, never three: `Not available` is its own bucket and is
          never folded into OK. There is deliberately no single "posture %" tile — a third
          of this population has no result, so no one percentage over it would be honest. */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <MiniStatCard
          label="Checks exposed"
          value={data.total_checks.toLocaleString()}
          variant="default"
          title="Checks the account's support plan exposes (DescribeTrustedAdvisorChecks). The full population — the denominator every ratio on this card names explicitly."
          sub={
            unsummarized > 0
              ? `${unsummarized.toLocaleString()} returned no summary`
              : `${data.checks_evaluated.toLocaleString()} returned a summary`
          }
        />
        <MiniStatCard
          label="OK"
          value={data.ok.toLocaleString()}
          variant="success"
          title={`${data.ok.toLocaleString()} checks passed, out of the ${resolved.toLocaleString()} that produced a verdict. NOT out of ${data.total_checks.toLocaleString()} — ${data.not_available.toLocaleString()} checks have no result and are excluded from this denominator rather than counted as passes.`}
          sub={resolved > 0 ? `${((data.ok / resolved) * 100).toFixed(0)}% of ${resolved.toLocaleString()} resolved` : undefined}
        />
        <MiniStatCard
          label="Warning"
          value={data.warning.toLocaleString()}
          variant={data.warning > 0 ? 'warning' : 'default'}
          title="Checks flagging a condition AWS recommends reviewing."
          sub={resolved > 0 ? `of ${resolved.toLocaleString()} resolved` : undefined}
        />
        <MiniStatCard
          label="Error"
          value={data.error.toLocaleString()}
          variant={data.error > 0 ? 'danger' : 'default'}
          title="Checks at AWS's highest severity. A configuration finding on a resource — not an agent incident."
          sub={resolved > 0 ? `of ${resolved.toLocaleString()} resolved` : undefined}
        />
        <MiniStatCard
          label="Not available"
          // Muted, never success and never danger. This is "no result", which is neither a
          // pass nor a failure — and it is over a third of the population here.
          value={data.not_available.toLocaleString()}
          variant="muted"
          title="Checks that returned no current result — usually a support-plan limitation, or no resource of the relevant type in the account. Neither a pass nor a failure: these are excluded from the OK/Warning/Error denominator rather than absorbed into it."
          sub={
            <span className="inline-flex items-center gap-1">
              {data.total_checks > 0 ? `${((data.not_available / data.total_checks) * 100).toFixed(0)}% of all checks` : 'no result'}
              <NotMeasuredChip title="A not-available check has not been evaluated. Counting it as OK would turn an unknown into a pass; dropping it would shrink the estate from the real total. It is kept as its own bucket in every number on this card." />
            </span>
          }
        />
      </div>

      {/* Accounting leaks, surfaced rather than hidden. Both are zero on a healthy read, and
          both would otherwise vanish into a subtraction. */}
      {(unsummarized > 0 || unclassified > 0) && (
        <p className="mt-3 text-[11px] text-amber-700 bg-amber-50/70 border border-amber-200 rounded-lg px-3 py-2 flex items-start gap-1.5">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600" />
          <span>
            {unsummarized > 0 && (
              <>
                {unsummarized.toLocaleString()} of {data.total_checks.toLocaleString()} checks
                returned no summary at all, so they appear in no status bucket above &mdash;
                distinct from <em>not available</em>, which is a summary reporting no result.{' '}
              </>
            )}
            {unclassified > 0 && (
              <>
                {unclassified.toLocaleString()} summar{unclassified === 1 ? 'y' : 'ies'} carried a
                status outside the four buckets AWS documents, so {unclassified === 1 ? 'it is' : 'they are'}{' '}
                counted in neither.
              </>
            )}
          </span>
        </p>
      )}

      {/* Per-category breakdown. Stacked so the grey `Not available` band is visible at its
          true size per category — on this account it dominates Security and Operational
          Excellence, which a three-series chart would have hidden entirely. */}
      {chartData.length > 0 && (
        <div className="mt-5">
          <div className="flex items-center gap-2 mb-1">
            <h4 className="text-xs font-semibold text-slate-700">By category</h4>
            <span
              className="text-[10px] text-slate-400 cursor-help"
              title="Every bar is the full check count for that category, stacked by status. The grey band is checks with no result — shown at full size rather than dropped, so each bar's length is the real population."
            >
              full check count per category, stacked by status
            </span>
          </div>
          <ResponsiveContainer width="100%" height={Math.max(150, chartData.length * 34)}>
            <BarChart
              data={chartData}
              layout="vertical"
              margin={{ top: 4, right: 24, left: 8, bottom: 4 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 10, fill: '#64748b' }} allowDecimals={false} />
              <YAxis
                type="category"
                dataKey="name"
                width={132}
                tick={{ fontSize: 10, fill: '#475569' }}
              />
              <Tooltip contentStyle={tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: 10 }} />
              {TA_STATUS_META.map((s) => (
                <Bar key={s.key} dataKey={s.label} stackId="status" fill={s.color} barSize={14} />
              ))}
            </BarChart>
          </ResponsiveContainer>
          <div className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-0.5">
            {categories.map((c) => (
              <div key={c.category} className="text-[10px] text-slate-400 leading-snug" title={TA_CATEGORY_HINT[c.category]}>
                <span className="font-medium text-slate-500">{c.label}</span>{' '}
                &mdash; {c.total_checks.toLocaleString()} checks
                {c.not_available > 0 && `, ${c.not_available.toLocaleString()} with no result`}
                {c.flagged_resources > 0 && `, ${c.flagged_resources.toLocaleString()} resources flagged`}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Flagged volume + the cost slice, each scoped to its own denominator. */}
      <div className="mt-5 grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Checks flagging resources</div>
          <div className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
            {data.flagged_checks.toLocaleString()}
            <span className="text-[11px] font-normal text-slate-400"> of {data.total_checks.toLocaleString()}</span>
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {data.total_flagged_resources.toLocaleString()} resources flagged in total
          </div>
        </div>
        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Cost-optimizing checks</div>
          <div className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
            {cost ? cost.total_checks.toLocaleString() : NOT_MEASURED}
            {cost && <span className="text-[11px] font-normal text-slate-400"> of {data.total_checks.toLocaleString()}</span>}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {cost
              ? `${cost.warning.toLocaleString()} warning · ${cost.ok.toLocaleString()} ok · ${cost.not_available.toLocaleString()} no result`
              : 'No cost-optimizing category in this response.'}
          </div>
        </div>
        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Estimated monthly savings</div>
          {/* Not emerald. AWS's own estimate from the cost-optimizing checks only — a
              figure to verify, not a realised saving, and it covers one of six categories. */}
          <div className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
            {usd0(data.estimated_monthly_savings)}
            <span className="text-[11px] font-normal text-slate-400">/mo</span>
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            AWS's estimate, from the cost-optimizing checks only. Spend analysis and
            commitment planning live in Govern &rarr; FinOps
            (<code className="text-[9px] bg-slate-100 px-1 rounded">/govern/finops</code>).
          </div>
        </div>
      </div>

      {/* Top flagged checks. Check NAMES only — the backend deliberately never surfaces the
          flagged resource identifiers, so nothing here can leak an ARN or an account id. */}
      {topFlagged.length > 0 && (
        <div className="mt-5">
          <div className="flex items-center justify-between gap-2 mb-2">
            <h4 className="text-xs font-semibold text-slate-700">Most resources flagged</h4>
            <span className="text-[10px] text-slate-400">
              top {topFlagged.length} of {data.flagged_checks.toLocaleString()} flagging checks
            </span>
          </div>
          <div className="overflow-x-auto -mx-1">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-200">
                  <th scope="col" className="px-2 py-1.5 font-semibold">Check</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold">Category</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold">Status</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold text-right">Resources</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {topFlagged.map((c, i) => (
                  <tr key={`${c.name}-${i}`} className="hover:bg-slate-50/70">
                    <td className="px-2 py-1.5 text-slate-800 max-w-[30rem]" title={c.name}>{c.name}</td>
                    <td className="px-2 py-1.5 text-slate-500 whitespace-nowrap">
                      {data.by_category?.find((b) => b.category === c.category)?.label
                        ?? c.category.replace(/_/g, ' ')}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      <span
                        className={`inline-block text-[10px] px-1.5 py-0.5 rounded border ${
                          c.status === 'error'
                            ? 'bg-red-50 text-red-700 border-red-200'
                            : c.status === 'warning'
                              ? 'bg-amber-50 text-amber-700 border-amber-200'
                              : 'bg-slate-50 text-slate-500 border-slate-200'
                        }`}
                      >
                        {c.status}
                      </span>
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums font-medium text-slate-800">
                      {c.resources_flagged.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[10px] text-slate-400">
            Check names only. The flagged resource identifiers are never returned by this
            endpoint, so they cannot be listed here &mdash; open Trusted Advisor in the AWS
            console for the per-resource detail.
          </p>
        </div>
      )}

      {data.note && (
        <p className="mt-3 text-[11px] text-slate-500 flex items-start gap-1.5">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          {data.note}
        </p>
      )}

      <NotAnAgentPostureClaim />
    </TrustedAdvisorShell>
  );
}

export default TrustedAdvisorSection;
