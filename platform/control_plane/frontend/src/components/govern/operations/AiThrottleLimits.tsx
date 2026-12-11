/**
 * AI Throttle Limits — the surface for `/api/v1/govern/service-quotas/ai`.
 *
 * WHY THIS COMPONENT EXISTS
 * -------------------------
 * The endpoint returned real, measured AWS Service Quotas data for Bedrock, SageMaker and
 * Bedrock AgentCore and had ZERO consumers — 811 matched throttle quotas with no way for a
 * user to see any of them. (Precedent for why that matters: a Trusted Advisor endpoint with
 * 639 measured checks had exactly one renderer, and when that renderer was deleted no type
 * error, test or lint rule noticed. Orphaned data does not announce itself.)
 *
 * WHAT THE HEADLINE IS, AND WHY
 * -----------------------------
 * Not the row count: 400 is AVA's own display cap, so it is a fact about this UI and not
 * about the account. Not "199 adjustable" alone either — actionable, but it says nothing
 * about risk. The headline is OBSERVABILITY COVERAGE: how many of these ceilings AWS
 * publishes a usage metric for, i.e. how many you could even know you were approaching.
 * It is measured directly from `has_usage_metric` and is the closest thing to a headroom
 * signal the payload supports. Measured 2026-10-26, us-east-1:
 *
 *     98 of 400 surfaced quotas are observable
 *       bedrock-agentcore  89 of 147  (AWS/Usage CallCount — API call rates)
 *       sagemaker           9 of  86  (AWS/Usage ResourceCount — resource counts)
 *       bedrock             0 of 167
 *     0 of the 50 model-token-throughput quotas (tpm/tpd/provisioned throughput)
 *
 * So the answer for Bedrock specifically is: none of it is observable.
 *
 * WHAT IS DELIBERATELY NOT COMPUTED
 * ---------------------------------
 * No utilisation %, no headroom, no runway, no risk score. The payload carries ceilings and
 * an observability flag, and nothing else. `/govern/capacity/quotas` does carry a `usage`
 * field and overlaps this payload on 13 quota codes — but all 13 report usage 0.0, and that
 * endpoint's own note says those zeros mean "AWS publishes no CloudWatch usage metric for
 * them, not because they are idle". Joining the two would have produced 13 confident 0%
 * utilisation bars out of exactly that non-measurement, so the join was not made.
 *
 * WHERE IT IS MOUNTED, AND WHY HERE
 * ---------------------------------
 * A tab on Capacity Planning inside AI Ops, not the executive workspace. Measured latency:
 * 13.0s and 21.5s on two cold reads, 38ms warm, backend TTL 300s. A multi-second read has
 * no business behind a sub-second surface, and the 300s TTL means a demo pause longer than
 * five minutes pays the cold cost again. Tab-gated so the page load never pays it unasked,
 * and `PendingDataBadge` while it is in flight.
 */

import { useEffect, useState, useMemo } from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from 'recharts';
import StatCard from '../StatCard';
import { Icon } from '../icons';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED } from '../KpiProvenance';
import { settleRead, type ReadFailure } from './readFailure';
import {
  governServiceQuotas,
  type GovernAiCapacityQuotasResponse,
  type GovernAiCapacityQuota,
} from '../../../api/client';
import {
  rollupAiQuotas,
  byCategoryObservability,
  byServiceCoverage,
  filterQuotas,
  formatCeiling,
  ceilingCaveat,
  CATEGORY_LABELS,
  DEFAULT_AI_QUOTA_FILTERS,
  type AiQuotaFilters,
} from './aiQuotaDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** Rows rendered at once. The filters are the way to see past this, and the count says so. */
const RENDER_LIMIT = 60;

const tooltipStyle = {
  backgroundColor: 'white',
  border: '1px solid #e2e8f0',
  borderRadius: '0.5rem',
  fontSize: '11px',
};

export default function AiThrottleLimits() {
  const [resp, setResp] = useState<GovernAiCapacityQuotasResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ReadFailure | null>(null);
  const [filters, setFilters] = useState<AiQuotaFilters>(DEFAULT_AI_QUOTA_FILTERS);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const read = await settleRead(
        governServiceQuotas.aiThrottleQuotas(),
        'The AI throttle quota read',
      );
      if (cancelled) return;
      if (read.ok) {
        setResp(read.payload);
        setFailure(null);
      } else {
        // The payload stays null, which is what every panel below gates on. A failed read
        // must not leave a zero behind.
        setResp(null);
        setFailure(read.failure);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const rollup = useMemo(() => rollupAiQuotas(resp), [resp]);
  const quotas: GovernAiCapacityQuota[] = resp?.quotas ?? [];
  const categoryRows = useMemo(() => byCategoryObservability(quotas), [quotas]);
  const serviceRows = useMemo(() => byServiceCoverage(resp), [resp]);
  const filtered = useMemo(() => filterQuotas(quotas, filters), [quotas, filters]);
  const caveat = ceilingCaveat(rollup);

  const serviceOptions = useMemo(
    () => serviceRows.map((r) => ({ code: r.serviceCode, name: r.serviceName })),
    [serviceRows],
  );
  const categoryOptions = useMemo(
    () => categoryRows.map((r) => ({ key: r.category, label: r.label })),
    [categoryRows],
  );

  // `x === null ? NOT_MEASURED : String(x)`. Never `x || NOT_MEASURED`: a measured 0 is
  // falsy and would be replaced by a dash, turning a real finding into an absence.
  const num = (x: number | null): string => (x === null ? NOT_MEASURED : String(x));

  return (
    <div className="space-y-4">
      {/* ── Header + badge. One source, so one badge, gated on this payload only. ── */}
      <div className={`${CARD} p-4`}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Icon name="signal" className="w-4 h-4 text-slate-500" />
              AI Throttle Ceilings
            </h3>
            <p className="text-[11px] text-slate-500 mt-1">
              TPM, RPM, RPS, concurrency and provisioned-throughput limits for Amazon
              Bedrock, SageMaker and Bedrock AgentCore, read from AWS Service Quotas
              {rollup.region === null ? '' : ` in ${rollup.region}`}.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {loading ? (
              <PendingDataBadge api="/govern/service-quotas/ai" />
            ) : (
              /* `live={rollup.isLive}` is a FLOOR: a `live: true` payload with no rows is a
                 measured empty, not a live surface, so the rollup requires a row count. A
                 false value renders as the Demo badge, which is the correct read — nothing
                 was measured. */
              <LiveDataBadge
                live={rollup.isLive}
                source="AWS Service Quotas"
                detail={
                  rollup.isPartial
                    ? 'Partial read — some AI service codes did not answer. See the services row below.'
                    : undefined
                }
              />
            )}
          </div>
        </div>

        {rollup.note !== null && (
          <p className="text-[10px] text-slate-400 mt-2 font-mono break-words">{rollup.note}</p>
        )}
      </div>

      {/* ── A failed read says so, and says nothing else. No verdict, reassuring or not. ── */}
      {failure !== null && (
        <div className={`${CARD} p-4 border-amber-200`}>
          <div className="flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
            <div>
              <p className="text-xs font-medium text-slate-900">
                AI throttle quotas were not read
              </p>
              <p className="text-[11px] text-slate-600 mt-1">{failure.message}</p>
              {failure.detail !== null && (
                <p className="text-[10px] text-slate-400 mt-1 font-mono break-words">
                  {failure.detail}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── THE CAVEAT. Above the numbers, because it governs how to read all of them. ── */}
      {caveat !== null && (
        <div className="flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="scale" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
          <p className="text-[11px] text-slate-600 leading-relaxed">
            <span className="font-medium">A ceiling is not a risk.</span> {caveat}
          </p>
        </div>
      )}

      {/* ── Headline tiles ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard
          label="Observable Ceilings"
          value={
            rollup.observable === null || rollup.surfaced === null
              ? NOT_MEASURED
              : `${rollup.observable} / ${rollup.surfaced}`
          }
          sub={
            rollup.unobservable === null
              ? 'not measured'
              : `${rollup.unobservable} publish no usage metric`
          }
          // Deliberately 'default', not 'danger'. Low observability is a finding about AWS's
          // published metrics, not a breach, and a red tile would be a verdict this data
          // cannot support. No fall-through lands on alarm OR on reassurance.
          variant="default"
          icon={<Icon name="eye" className="w-5 h-5 text-slate-500" />}
        />
        <StatCard
          label="Model Throughput Observable"
          value={
            rollup.modelThroughputObservable === null || rollup.modelThroughputCeilings === null
              ? NOT_MEASURED
              : `${rollup.modelThroughputObservable} / ${rollup.modelThroughputCeilings}`
          }
          sub="tokens-per-min / day, provisioned throughput"
          variant="default"
          icon={<Icon name="cpu-chip" className="w-5 h-5 text-slate-500" />}
        />
        <StatCard
          label="Adjustable"
          value={
            rollup.adjustable === null || rollup.surfaced === null
              ? NOT_MEASURED
              : `${rollup.adjustable} / ${rollup.surfaced}`
          }
          sub={
            rollup.fixed === null
              ? 'not measured'
              : `${rollup.fixed} are fixed by AWS`
          }
          variant="default"
          icon={<Icon name="arrow-trending-up" className="w-5 h-5 text-slate-500" />}
        />
        <StatCard
          label="Shown of Matched"
          value={
            rollup.surfaced === null
              ? NOT_MEASURED
              : rollup.matched === null
                ? String(rollup.surfaced)
                : `${rollup.surfaced} / ${rollup.matched}`
          }
          sub={
            rollup.matched === null
              ? 'matched total not reported by this backend'
              : rollup.hiddenByCap === 0
                ? 'every matched quota is shown'
                : `${rollup.hiddenByCap} matched but not in this payload`
          }
          variant="default"
          icon={<Icon name="funnel" className="w-5 h-5 text-slate-500" />}
        />
      </div>

      {/* ── Three buckets, stated as arithmetic so it can be checked on screen. ── */}
      {rollup.surfaced !== null && rollup.matched !== null && (
        <div className="flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="calculator" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
          <p className="text-[11px] text-slate-600 leading-relaxed">
            Of {rollup.matched} throttle quotas AWS matched across{' '}
            {num(rollup.servicesMeasured)} of {num(rollup.servicesAttempted)} AI service
            codes: <span className="font-medium">{num(rollup.observable)} observable</span>,{' '}
            <span className="font-medium">{num(rollup.unobservable)} not observable</span>, and{' '}
            <span className="font-medium">
              {num(rollup.observabilityUnknown)} whose observability is unknown
            </span>{' '}
            because they fall outside the {rollup.surfaced}-row display cap. The third bucket
            is not folded into the second — rows that were not read are not rows that lack a
            metric.
            {rollup.servicesUnmeasured !== null && rollup.servicesUnmeasured > 0 && (
              <>
                {' '}
                <span className="font-medium text-amber-700">
                  {rollup.servicesUnmeasured} service code(s) did not answer
                </span>
                , so this is a partial read and their quotas are absent entirely rather than
                counted as zero.
              </>
            )}
          </p>
        </div>
      )}

      {/* ── The chart that carries the finding ── */}
      {categoryRows.length > 0 && (
        <div className={`${CARD} p-4`}>
          <h4 className="text-xs font-semibold text-slate-900 mb-1">
            Observability by throttle dimension
          </h4>
          <p className="text-[11px] text-slate-500 mb-3">
            Each bar is the number of quotas limiting that dimension, split by whether AWS
            publishes a CloudWatch usage metric for it. The unshaded portion is where AVA can
            show you a limit but no proximity to it.
          </p>
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={categoryRows} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#64748b' }} interval={0} />
              <YAxis tick={{ fontSize: 10, fill: '#64748b' }} allowDecimals={false} />
              <Tooltip contentStyle={tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar
                dataKey="observable"
                stackId="o"
                name="Usage metric published"
                fill="#0f766e"
                radius={[0, 0, 0, 0]}
              />
              <Bar
                dataKey="unobservable"
                stackId="o"
                name="No usage metric"
                fill="#cbd5e1"
                radius={[3, 3, 0, 0]}
              />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* ── Per-service coverage: shown vs matched, never conflated ── */}
      {serviceRows.length > 0 && (
        <div className={`${CARD} p-4`}>
          <h4 className="text-xs font-semibold text-slate-900 mb-1">By AI service</h4>
          <p className="text-[11px] text-slate-500 mb-3">
            &ldquo;Shown&rdquo; is what this payload contains; &ldquo;matched&rdquo; is what
            AWS reported before AVA&rsquo;s display cap. They are different numbers and are
            never added together.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-left text-slate-500 border-b border-slate-200">
                  <th className="py-1.5 pr-3 font-medium">Service</th>
                  <th className="py-1.5 pr-3 font-medium text-right">Shown</th>
                  <th className="py-1.5 pr-3 font-medium text-right">Matched</th>
                  <th className="py-1.5 pr-3 font-medium text-right">Not shown</th>
                  <th className="py-1.5 pr-3 font-medium text-right">Observable</th>
                  <th className="py-1.5 font-medium text-right">Adjustable</th>
                </tr>
              </thead>
              <tbody>
                {serviceRows.map((r) => {
                  const svcRows = quotas.filter((q) => q.service_code === r.serviceCode);
                  const obs = svcRows.filter((q) => q.has_usage_metric === true).length;
                  const adj = svcRows.filter((q) => q.adjustable === true).length;
                  return (
                    <tr key={r.serviceCode} className="border-b border-slate-100 last:border-0">
                      <td className="py-1.5 pr-3 text-slate-800">{r.serviceName}</td>
                      <td className="py-1.5 pr-3 text-right font-mono text-slate-900">
                        {r.shown}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono text-slate-600">
                        {r.matched === null ? NOT_MEASURED : r.matched}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono text-slate-500">
                        {r.hidden === null ? NOT_MEASURED : r.hidden}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono text-slate-600">
                        {obs} / {r.shown}
                      </td>
                      <td className="py-1.5 text-right font-mono text-slate-600">
                        {adj} / {r.shown}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Filters + rows ── */}
      {quotas.length > 0 && (
        <div className={`${CARD} p-4`}>
          <div className="flex items-center gap-2 mb-3 flex-wrap">
            <Icon name="funnel" className="w-3.5 h-3.5 text-slate-400" />
            <select
              aria-label="Filter by service"
              value={filters.service}
              onChange={(e) => setFilters({ ...filters, service: e.target.value })}
              className="text-[11px] border border-slate-200 rounded-md px-2 py-1 bg-white text-slate-700"
            >
              <option value="all">All services</option>
              {serviceOptions.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by throttle dimension"
              value={filters.category}
              onChange={(e) =>
                setFilters({ ...filters, category: e.target.value as AiQuotaFilters['category'] })
              }
              className="text-[11px] border border-slate-200 rounded-md px-2 py-1 bg-white text-slate-700"
            >
              <option value="all">All dimensions</option>
              {categoryOptions.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by adjustability"
              value={filters.adjustable}
              onChange={(e) =>
                setFilters({
                  ...filters,
                  adjustable: e.target.value as AiQuotaFilters['adjustable'],
                })
              }
              className="text-[11px] border border-slate-200 rounded-md px-2 py-1 bg-white text-slate-700"
            >
              <option value="all">Adjustable + fixed</option>
              <option value="adjustable">Adjustable only</option>
              <option value="fixed">Fixed only</option>
            </select>
            <select
              aria-label="Filter by observability"
              value={filters.observable}
              onChange={(e) =>
                setFilters({
                  ...filters,
                  observable: e.target.value as AiQuotaFilters['observable'],
                })
              }
              className="text-[11px] border border-slate-200 rounded-md px-2 py-1 bg-white text-slate-700"
            >
              <option value="all">Any observability</option>
              <option value="observable">Usage metric published</option>
              <option value="unobservable">No usage metric</option>
            </select>
            <input
              aria-label="Search quota name or code"
              type="text"
              placeholder="Search name or L-code…"
              value={filters.search}
              onChange={(e) => setFilters({ ...filters, search: e.target.value })}
              className="text-[11px] border border-slate-200 rounded-md px-2 py-1 bg-white text-slate-700 flex-1 min-w-[160px]"
            />
          </div>

          <p className="text-[11px] text-slate-500 mb-2">
            {filtered.length === 0
              ? 'No quota in this payload matches those filters.'
              : `${filtered.length} of ${quotas.length} shown quotas match` +
                (filtered.length > RENDER_LIMIT
                  ? `; the first ${RENDER_LIMIT} are listed. Narrow the filters to see the rest.`
                  : '.')}
          </p>

          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-left text-slate-500 border-b border-slate-200">
                  <th className="py-1.5 pr-3 font-medium">Quota</th>
                  <th className="py-1.5 pr-3 font-medium">Service</th>
                  <th className="py-1.5 pr-3 font-medium">Dimension</th>
                  <th className="py-1.5 pr-3 font-medium text-right">Ceiling</th>
                  <th className="py-1.5 pr-3 font-medium">Raisable</th>
                  <th className="py-1.5 font-medium">Usage metric</th>
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, RENDER_LIMIT).map((q) => (
                  <tr
                    key={`${q.service_code}:${q.quota_code}`}
                    className="border-b border-slate-100 last:border-0 hover:bg-slate-50/60"
                  >
                    <td className="py-1.5 pr-3 text-slate-800">
                      {q.quota_name}
                      <span className="ml-1.5 text-[10px] text-slate-400 font-mono">
                        {q.quota_code}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 text-slate-600">{q.service_name}</td>
                    <td className="py-1.5 pr-3 text-slate-600">
                      {CATEGORY_LABELS[q.category] ?? q.category}
                    </td>
                    {/* `unit` is deliberately not rendered: AWS returns the literal string
                        "None" for all 400 of these, so "5000 None" would be the result. The
                        dimension column carries the unit instead. */}
                    <td className="py-1.5 pr-3 text-right font-mono text-slate-900">
                      {formatCeiling(q.value)}
                    </td>
                    <td className="py-1.5 pr-3">
                      {q.adjustable ? (
                        <span className="inline-flex items-center gap-1 text-slate-700">
                          <Icon name="arrow-trending-up" className="w-3 h-3 text-slate-400" />
                          Adjustable
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-slate-400">
                          <Icon name="lock-closed" className="w-3 h-3" />
                          Fixed
                        </span>
                      )}
                    </td>
                    <td className="py-1.5">
                      {q.has_usage_metric ? (
                        <span
                          className="inline-flex items-center gap-1 text-teal-700"
                          title={`${q.usage_metric_namespace ?? ''} ${q.usage_metric_name ?? ''}`.trim()}
                        >
                          <Icon name="eye" className="w-3 h-3" />
                          {q.usage_metric_namespace ?? ''} {q.usage_metric_name ?? ''}
                        </span>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 text-slate-400"
                          title="AWS publishes no CloudWatch usage metric for this quota, so proximity to it cannot be measured here."
                        >
                          <Icon name="eye-slash" className="w-3 h-3" />
                          None published
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Measured-empty is its own state, distinct from a failed read above. ── */}
      {!loading && failure === null && quotas.length === 0 && (
        <div className={`${CARD} p-6 text-center`}>
          <Icon name="signal" className="w-6 h-6 text-slate-300 mx-auto mb-2" />
          <p className="text-xs font-medium text-slate-700">
            No AI throttle quotas were returned
          </p>
          <p className="text-[11px] text-slate-500 mt-1">
            Service Quotas answered{rollup.region === null ? '' : ` for ${rollup.region}`} but
            matched no TPM/RPM/concurrency quota for Bedrock, SageMaker or AgentCore. This is
            a measured empty result, not a failed read — the read failure state is separate.
          </p>
        </div>
      )}
    </div>
  );
}
