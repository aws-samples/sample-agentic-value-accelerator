/**
 * CapacityManagement — AWS Service Quotas monitoring for AI capacity planning.
 *
 * Prevents service limit surprises by tracking AI-relevant quotas (Bedrock,
 * SageMaker, Lambda, CloudWatch, IAM) and alerting when approaching limits.
 *
 * Grounded, in priority order:
 *  1. LIVE   - Real AWS Service Quotas with CloudWatch usage metrics.
 *  2. MOCK   - Illustrative data when Service Quotas API is unavailable.
 */
import { useState, useEffect, useMemo } from 'react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import StatCard, { type StatCardVariant } from '../StatCard';
import { Icon, type IconName } from '../icons';
import {
  governCapacityApi,
  type QuotasResponse,
  type AlertsResponse,
  type UsageHistoryResponse,
  type ServiceQuota,
  type QuotaIncreaseRequest,
} from '../../../api/client';
import { tooltipStyle } from '../mockData';
import { compareByUsagePct, notAssessedTitle, usageStatus } from '../operations/capacityUsageDerive';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

type ServiceFilter = 'all' | 'bedrock' | 'sagemaker' | 'lambda' | 'cloudwatch' | 'iam';
type SortField = 'usage_pct' | 'service_name' | 'quota_name';
type SortDirection = 'asc' | 'desc';

const SERVICE_ICONS: Record<string, IconName> = {
  bedrock: 'sparkles',
  sagemaker: 'cpu-chip',
  lambda: 'bolt',
  cloudwatch: 'chart-bar',
  iam: 'users',
};

const STATUS_COLORS: Record<string, { bg: string; text: string; bar: string }> = {
  ok: { bg: 'bg-emerald-50', text: 'text-emerald-700', bar: 'bg-emerald-500' },
  attention: { bg: 'bg-blue-50', text: 'text-blue-700', bar: 'bg-blue-500' },
  warning: { bg: 'bg-amber-50', text: 'text-amber-700', bar: 'bg-amber-500' },
  critical: { bg: 'bg-rose-50', text: 'text-rose-700', bar: 'bg-rose-500' },
  // Slate, deliberately. Not emerald (which would read as a measured all-clear) and not
  // rose (which is the false alarm this state exists to replace). A quota whose usage
  // cannot be compared to its limit has no colour on the risk scale.
  not_assessed: { bg: 'bg-slate-50', text: 'text-slate-500', bar: 'bg-slate-200' },
};

const SERVICE_LABELS: Record<string, string> = {
  bedrock: 'Bedrock',
  sagemaker: 'SageMaker',
  lambda: 'Lambda',
  cloudwatch: 'CloudWatch',
  iam: 'IAM',
};

/**
 * Risk band from a usage percentage.
 *
 * Delegates to the shared `usageStatus`, which the Operations capacity surface uses too.
 * This was a private copy taking a plain `number`, and because the backend sent 0 for
 * every quota it could not measure, 88 of 92 quotas in us-east-1 arrived at `return 'ok'`
 * — an all-clear derived from the absence of a measurement. `null` maps to
 * `not_assessed`, never to `ok`.
 */
function getStatusFromPct(pct: number | null): string {
  return usageStatus(pct);
}

// ════════════════════════════════════════════════════════════════════════════════════════
// THE QUOTA READ'S THREE TIERS, EXPORTED SO A GATE CAN DRIVE THE LOGIC.
//
// This file already applies exactly this reasoning to the ALERTS payload (see the badge
// block in the completeness panel below). It did NOT apply it to the QUOTAS payload, and
// the consequence was an explicit all-clear on a failed read.
//
// MEASURED, from the service's own degrade arm at
// `backend/src/services/govern_capacity_service.py:1619-1621`:
//
//     "`at_risk_count` and `critical_count` are 0 here and that is honest only because
//      `services_measured=0` sits beside them: they are counts over the measured set, and
//      the measured set is empty. They are not a claim that nothing is at risk."
//
// `services_measured` appeared on this page in exactly ONE place — inside the `detail`
// tooltip of the header `LiveDataBadge`, which only renders when `live` is true. So on
// the degrade the one field that makes the zeros honest was not on screen at all, while
// "At Risk: 0" and "Critical: 0" rendered in the green `success` variant and the at-risk
// sidebar rendered an emerald check-circle reading "All 0 assessed quotas within safe
// limits" — reachable PRECISELY because `quotas_usage_not_assessed === 0` on a degrade,
// which routes past the caveated arm written for a partial read.
//
// `live` here is NOT "something answered": the response model defines it as
// `services_unmeasured === 0`, so a partial read of real data reports `live: false` with
// genuinely measured rows. Withholding those would be wrong in the other direction — the
// same mistake a `MockDataBadge` over three measured services makes. Hence three tiers.
// ════════════════════════════════════════════════════════════════════════════════════════

type QuotaPayload = Pick<
  QuotasResponse,
  'live' | 'services_measured' | 'quotas_usage_assessed' | 'quotas_usage_not_assessed'
>;

export type QuotaReadTier = 'no-answer' | 'nothing-measured' | 'partial' | 'complete';

/**
 * What the quota read is entitled to claim.
 *
 *   no-answer         the fetch failed or has not returned. No number, no badge.
 *   nothing-measured  the server answered and read NO service to completion. Its zeros
 *                     are counts over an empty set; no number may render.
 *   partial           some services were read. The counts are real but are FLOORS.
 *   complete          every monitored service was read. Only this tier earns an
 *                     all-clear.
 */
export function quotaReadTier(data: QuotaPayload | null): QuotaReadTier {
  if (data === null) return 'no-answer';
  if (data.live === true) return 'complete';
  return data.services_measured > 0 ? 'partial' : 'nothing-measured';
}

/** Whether a count from this read may render as a number at all. */
export function quotaCountsArePublishable(tier: QuotaReadTier): boolean {
  return tier === 'complete' || tier === 'partial';
}

/**
 * The colour a risk count earns. **THE COLOUR IS WITHHELD WITH THE NUMBER.**
 *
 * The old call sites were `variant={atRiskCount > 0 ? 'warning' : 'success'}`, which took
 * the green `success` arm on every failed read — a reader scanning a KPI row for colour
 * never reaches the badge. A zero from a PARTIAL read is not green either: a quota that
 * breached inside an unread service cannot be in the count.
 */
export function riskCountVariant(
  tier: QuotaReadTier,
  count: number,
  hit: 'warning' | 'danger',
): StatCardVariant {
  if (!quotaCountsArePublishable(tier)) return 'muted';
  if (count > 0) return hit;
  return tier === 'complete' ? 'success' : 'muted';
}

/**
 * Whether an emerald "within safe limits" all-clear is EARNED.
 *
 * Three conjuncts, each one a way the old arm was reachable without a measurement:
 *   - the read must be COMPLETE (not a degrade, not a partial, not absent);
 *   - every row's usage must have been comparable to its limit; and
 *   - at least one row must have been assessed, or the sentence is vacuous — "All 0
 *     assessed quotas within safe limits" is what a degrade actually rendered.
 */
export function allClearIsEarned(data: QuotaPayload | null): boolean {
  if (quotaReadTier(data) !== 'complete') return false;
  return data!.quotas_usage_not_assessed === 0 && data!.quotas_usage_assessed > 0;
}

/**
 * Why there is no quota figure, or `null` when the counts are publishable.
 *
 * Prefers the server's own `note`, which names WHICH service failed with WHICH AWS error
 * code — a fact no integer on this page can carry and that a paraphrase destroys.
 */
export function quotaAbsenceReason(
  data: (QuotaPayload & { note?: string | null }) | null,
  loading: boolean,
): string | null {
  const tier = quotaReadTier(data);
  if (quotaCountsArePublishable(tier)) return null;
  if (loading) return 'Reading AWS Service Quotas…';
  if (data === null) {
    return 'The Service Quotas read did not answer, so no quota count is shown. A failed '
      + 'read is not an all-clear.';
  }
  return data.note
    ?? 'No monitored service was read to completion, so the at-risk and critical counts '
      + 'would be counts over an empty set rather than a finding of zero.';
}

export default function CapacityManagement() {
  const [quotasData, setQuotasData] = useState<QuotasResponse | null>(null);
  /**
   * THE GETTER WAS ELIDED. This was `const [, setAlertsData]`, so the setter was
   * write-only: the component fetched `governCapacityApi.alerts()` on every mount, stored
   * it, and had no way to read it back. Nothing from the alerts payload could reach the
   * DOM — not the alert list, not `warning_count`, not `critical_count`, and not the
   * measured/attempted split, which at the time existed only inside the `note` string.
   *
   * So "the counts are API-only and invisible" was not a missing render; it was a missing
   * binding. Restored, and the split is now rendered below as a completeness statement.
   */
  const [alertsData, setAlertsData] = useState<AlertsResponse | null>(null);
  const [historyData, setHistoryData] = useState<UsageHistoryResponse | null>(null);
  const [selectedService, setSelectedService] = useState<string | null>(null);
  /** The QUOTAS read only. Named by what it gates, so it cannot drift into a page flag. */
  const [loading, setLoading] = useState(true);
  /** The ALERTS read only — a separate, much cheaper call. See the fetch effect. */
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Filter and sort state
  const [filter, setFilter] = useState<ServiceFilter>('all');
  const [sortField, setSortField] = useState<SortField>('usage_pct');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');

  // Request increase modal
  const [showIncreaseModal, setShowIncreaseModal] = useState(false);
  const [selectedQuota, setSelectedQuota] = useState<ServiceQuota | null>(null);
  const [increaseValue, setIncreaseValue] = useState('');
  const [increaseReason, setIncreaseReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitResult, setSubmitResult] = useState<{ status: string; message: string } | null>(null);

  /**
   * ADMIN, MIRRORING THE SERVER. `POST /govern/capacity/request-increase` is
   * `require_role(Role.ADMIN)` at `backend/src/api/routes/govern_capacity.py:136` — read
   * out of the route table, not inferred. The three reads this page is built on
   * (`/quotas`, `/alerts`, `/history/{service}`) are all `Role.VIEWER`, so every
   * measurement here stays visible to a read-only user and only the request is gated.
   *
   * GATED ON THE ROW BUTTONS AS WELL AS ON SUBMIT, because the modal they open contains
   * nothing but the request form — no read a viewer cannot already see on the row it was
   * launched from. Offering an entry point into a form whose only button is dead is the
   * same defect one click further in.
   *
   * `roleRead ? roleLevel : null` keeps UNKNOWN distinct from read-only: a failed identity
   * read must not tell an admin they lack a role they hold.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Requesting a quota increase');

  /**
   * TWO INDEPENDENT READS, SETTLED INDEPENDENTLY — not one `Promise.all`.
   *
   * This was `Promise.all([quotas(), alerts()])` with a single `loading` flag cleared in
   * one `.finally()`, which coupled the two in both directions and was measured doing it:
   * the quota read walks Service Quotas and CloudWatch for five services and takes tens of
   * seconds (bedrock and sagemaker currently stop at their 20s budgets), while the alerts
   * read is a cheap projection of the same cached payload. Under `Promise.all` the alert
   * panel could not render until the slow read finished, so a panel with its data already
   * in hand sat behind a spinner for a minute. A live Playwright A/B caught it: with the
   * alerts response stubbed and returning instantly, the completeness panel was still
   * absent from the DOM after 60 seconds.
   *
   * It was also wrong in the error direction. A single `.catch()` set BOTH payloads to
   * `null`, so one failed read erased the other's measurement — a quota read that succeeded
   * was discarded because the alerts read did not, which is the OR-gate failure mode
   * applied to data instead of to spinners.
   *
   * Each read now has its own in-flight flag and its own failure, and each panel gates on
   * its own pair. `cancelled` is shared because it belongs to the effect, not to a read.
   */
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setAlertsLoading(true);

    governCapacityApi.quotas()
      .then((quotas) => { if (!cancelled) setQuotasData(quotas); })
      .catch(() => { if (!cancelled) setQuotasData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });

    governCapacityApi.alerts()
      .then((alerts) => { if (!cancelled) setAlertsData(alerts); })
      .catch(() => { if (!cancelled) setAlertsData(null); })
      .finally(() => { if (!cancelled) setAlertsLoading(false); });

    return () => { cancelled = true; };
  }, []);

  // Fetch history when service selected
  useEffect(() => {
    if (!selectedService) {
      setHistoryData(null);
      return;
    }

    let cancelled = false;
    setHistoryLoading(true);

    governCapacityApi.history(selectedService, 7)
      .then((data) => {
        if (!cancelled) setHistoryData(data);
      })
      .catch(() => {
        if (!cancelled) setHistoryData(null);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });

    return () => { cancelled = true; };
  }, [selectedService]);

  // Filtered and sorted quotas
  const filteredQuotas = useMemo(() => {
    if (!quotasData?.quotas) return [];

    let result = [...quotasData.quotas];

    // Apply filter
    if (filter !== 'all') {
      result = result.filter((q) => q.service_code === filter);
    }

    // Apply sort
    result.sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'usage_pct':
          // Unassessed rows (`usage_pct === null`) sort to the END in BOTH directions, so
          // this one case returns directly rather than feeding `comparison` into the
          // `sortDirection` flip below. `a.usage_pct - b.usage_pct` with a null coerces it
          // to 0, which put every quota whose usage AWS does not publish — 88 of 92 in
          // us-east-1 — at the healthy end of a utilisation sort as though it had been
          // measured and found idle. They are not idle and they are not ranked.
          if (a.usage_pct === null || b.usage_pct === null) {
            return compareByUsagePct(a, b);
          }
          comparison = a.usage_pct - b.usage_pct;
          break;
        case 'service_name':
          comparison = a.service_name.localeCompare(b.service_name);
          break;
        case 'quota_name':
          comparison = a.quota_name.localeCompare(b.quota_name);
          break;
      }
      return sortDirection === 'desc' ? -comparison : comparison;
    });

    return result;
  }, [quotasData, filter, sortField, sortDirection]);

  // Top 5 at-risk quotas for sidebar.
  //
  // `usage_pct === null` is excluded EXPLICITLY. `null >= 70` is false, so these rows were
  // already absent from the list — but relying on that coercion meant the exclusion was
  // accidental and silent. An unassessed quota is not at risk and is not safe either; the
  // honest place to say so is the panel's own count, not an omission nobody can see.
  const atRiskQuotas = useMemo(() => {
    if (!quotasData?.quotas) return [];
    return quotasData.quotas
      .filter((q): q is typeof q & { usage_pct: number } => q.usage_pct !== null)
      .filter((q) => q.usage_pct >= 70)
      .sort((a, b) => b.usage_pct - a.usage_pct)
      .slice(0, 5);
  }, [quotasData]);

  // Pending quota-increase requests are NOT MEASURED.
  //
  // This was `const pendingRequests = 0` with an "(illustrative count)" comment, rendered
  // in the KPI row beside three genuinely live Service Quotas counts and under this page's
  // single `LiveDataBadge`. A zero there is a measured-sounding claim that no quota increase
  // is in flight — and nothing checked. The backend has no pending-request read at all:
  // `govern_capacity.py` exposes only `quotas`, `alerts`, `history/{service}` and
  // `request-increase` (POST).
  //
  // A real GET could back this later: Service Quotas has
  // `list_requested_service_quota_change_history` (and the per-quota
  // `list_requested_service_quota_change_history_by_quota`), which returns CASE_OPENED /
  // PENDING / APPROVED / DENIED request records. Until that endpoint exists, the tile must
  // show absence, not a zero. Deliberately NOT built in this change.

  // KPIs.
  //
  // `?? 0` IS GONE FROM ALL THREE. It resolved both an absent response and a server
  // degrade to a well-typed zero, and the three tiles then rendered those zeros with no
  // provenance of any kind — the header badge's `detail` is the only place
  // `services_measured` appeared, and it does not render when `live` is false. See
  // `quotaReadTier` above for the measured backend reason.
  const quotaTier = quotaReadTier(quotasData);
  const quotaCountsShowable = quotaCountsArePublishable(quotaTier);
  const quotaAbsence = quotaAbsenceReason(quotasData, loading);
  /** Non-null only when the read measured something. Never 0 for an unmeasured read. */
  const totalQuotas = quotaCountsShowable ? quotasData!.total_monitored : null;
  const atRiskCount = quotaCountsShowable ? quotasData!.at_risk_count : null;
  const criticalCount = quotaCountsShowable ? quotasData!.critical_count : null;
  /** A partial read's counts are FLOORS: a breach in an unread service cannot be in them. */
  const quotaCountsAreFloors = quotaTier === 'partial';
  const quotaFloorTitle = quotasData === null
    ? ''
    : `Counted over ${quotasData.services_measured} of ${quotasData.services_attempted} `
      + 'monitored services. A quota that breached inside an unread service cannot appear '
      + 'in this count, so it is a floor rather than a total.';

  const live = quotasData?.live ?? false;

  /**
   * ALERT COMPLETENESS, read from the alerts payload's OWN fields.
   *
   * `services_unmeasured > 0` means the alert list is a FLOOR: a quota that breached in a
   * service nobody could read cannot appear in it, so an empty list is not an all-clear.
   * `null` here means the alerts read itself did not answer, which is a third state and
   * not the same as "complete and empty".
   */
  const alertsUnmeasured = alertsData === null ? null : alertsData.services_unmeasured;
  const alertsComplete = alertsUnmeasured === 0;

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('desc');
    }
  };

  const handleRequestIncrease = (quota: ServiceQuota) => {
    setSelectedQuota(quota);
    setIncreaseValue(String(Math.ceil(quota.value * 1.5)));
    setIncreaseReason('');
    setSubmitResult(null);
    setShowIncreaseModal(true);
  };

  const submitIncreaseRequest = async () => {
    if (!selectedQuota || !increaseValue || !increaseReason) return;

    setSubmitting(true);
    try {
      const request: QuotaIncreaseRequest = {
        service_code: selectedQuota.service_code,
        quota_code: selectedQuota.quota_code,
        desired_value: parseFloat(increaseValue),
        reason: increaseReason,
      };
      const result = await governCapacityApi.requestIncrease(request);
      setSubmitResult({ status: result.status, message: result.message });
    } catch (err) {
      setSubmitResult({ status: 'error', message: 'Failed to submit request. Check permissions.' });
    } finally {
      setSubmitting(false);
    }
  };

  const trendChartData = useMemo(() => {
    if (!historyData?.data_points) return [];
    return historyData.data_points.map((dp) => ({
      date: new Date(dp.timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      usage: Math.round(dp.value),
      limit: Math.round(dp.limit),
    }));
  }, [historyData]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between flex-wrap gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-slate-900">Capacity Management</h2>
            {/* `live={live}` is passed explicitly even though the ternary already gates
              * this. A bare `<LiveDataBadge />` cannot degrade — it renders the green pill
              * unconditionally and its honesty rests entirely on the surrounding `if`, so
              * any later refactor of that `if` silently turns it into a false claim.
              *
              * This badge covers the QUOTAS payload only. The Usage Trend chart further
              * down is a separate read with its own `live`, and it carries its own badge
              * for that reason: a live quotas read next to a failed history read must not
              * paint the chart green. */}
            {live ? (
              <LiveDataBadge
                live={live}
                source="AWS Service Quotas + CloudWatch"
                detail={`${quotasData?.services_measured ?? 0} of ${quotasData?.services_attempted ?? 0} monitored services read to completion`}
              />
            ) : (
              <MockDataBadge integration="Grant servicequotas:* and cloudwatch:GetMetricStatistics to see real quotas" />
            )}
          </div>
          <p className="text-sm text-slate-500">
            Monitor AI service quotas to prevent limit surprises. Track usage trends and request increases proactively.
          </p>
        </div>
      </div>

      {/* KPI Cards.
        *
        * Each of the first three renders an em dash and the `muted` variant when the read
        * measured nothing, and carries the measured/attempted denominator as its sub-line
        * when it did. The denominator is the field the backend's own degrade comment says
        * these zeros are "honest only because" of, and until now it was unreachable
        * whenever it mattered. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <StatCard
          label="Quotas Monitored"
          value={totalQuotas === null ? NOT_MEASURED : totalQuotas}
          variant={totalQuotas === null ? 'muted' : 'info'}
          sub={totalQuotas === null
            ? <NotMeasuredChip title={quotaAbsence ?? 'No quota count was measured.'} />
            : quotaCountsAreFloors
              ? <span className="text-amber-700" title={quotaFloorTitle}>floor — partial read</span>
              : `${quotasData?.services_measured} of ${quotasData?.services_attempted} services read`}
          icon={<Icon name="clipboard-document-list" className="w-5 h-5 text-blue-500" />}
        />
        <StatCard
          label="At Risk (>80%)"
          value={atRiskCount === null ? NOT_MEASURED : atRiskCount}
          variant={riskCountVariant(quotaTier, atRiskCount ?? 0, 'warning')}
          sub={atRiskCount === null
            ? <NotMeasuredChip title={quotaAbsence ?? 'No at-risk count was measured.'} />
            : quotaCountsAreFloors
              ? <span className="text-amber-700" title={quotaFloorTitle}>floor — not an all-clear</span>
              : `over ${quotasData?.quotas_usage_assessed} assessed quota(s)`}
          icon={<Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500" />}
        />
        <StatCard
          label="Critical (>90%)"
          value={criticalCount === null ? NOT_MEASURED : criticalCount}
          variant={riskCountVariant(quotaTier, criticalCount ?? 0, 'danger')}
          sub={criticalCount === null
            ? <NotMeasuredChip title={quotaAbsence ?? 'No critical count was measured.'} />
            : quotaCountsAreFloors
              ? <span className="text-amber-700" title={quotaFloorTitle}>floor — not an all-clear</span>
              : `over ${quotasData?.quotas_usage_assessed} assessed quota(s)`}
          icon={<Icon name="exclamation-circle" className="w-5 h-5 text-rose-500" />}
        />
        <StatCard
          label="Requests Pending"
          value={NOT_MEASURED}
          variant="muted"
          icon={<Icon name="clock" className="w-5 h-5 text-slate-400" />}
          sub={
            <NotMeasuredChip
              title={
                'No endpoint reads pending quota-increase requests. The capacity API exposes '
                + 'quotas, alerts, per-service usage history and a request-increase POST — '
                + 'there is no pending-request read, so the number of increases in flight is '
                + 'unknown. This tile used to show 0, which asserted that none were in flight.'
              }
            />
          }
        />
      </div>

      {/* ── Alert completeness ──────────────────────────────────────────────────────
        * The measured/attempted split, as NUMBERS. It used to live only inside the
        * backend's `note` string, and this component rendered no `note` — so the only
        * statement of how complete the alert list was existed in an API response that
        * nothing displayed.
        *
        * Three states, never two, and the gate is this panel's OWN in-flight flag paired
        * with its own data — never the quota read's, which is tens of seconds slower.
        * Measured: under the old shared flag this panel was still absent from the DOM 60s
        * after its data had arrived. */}
      {alertsLoading && !alertsData ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon name="spinner" className="w-4 h-4 text-slate-400 animate-spin" />
            <span className="text-[12px] text-slate-500">Reading capacity alerts…</span>
          </div>
        </div>
      ) : alertsData === null ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-slate-400" />
            <span className="text-[12px] font-semibold text-slate-700">
              The capacity alerts read did not answer
            </span>
            <NotMeasuredChip title="The alerts endpoint did not return, so no alert count and no completeness split is available. This is distinct from a complete read that found no alerts at risk." />
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            No alert count is shown. A failed read is not an all-clear.
          </p>
        </div>
      ) : (
        <div
          className={`bg-white/80 backdrop-blur-sm rounded-xl border shadow-sm px-4 py-3 ${
            alertsComplete ? 'border-slate-200/60' : 'border-amber-200'
          }`}
          data-testid="capacity-alert-completeness"
        >
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[12px] font-semibold text-slate-800">
                  Quota alerts: {alertsData.warning_count} warning,{' '}
                  {alertsData.critical_count} critical
                </span>
                {/* THREE states, and the middle one is why this is not a ternary.
                  *
                  * Bound to the ALERTS payload's own `live`, never the quotas payload's —
                  * borrowing a sibling flag is how a green pill ends up over a store that
                  * measured nothing. But `live === false` here has two causes and only one
                  * of them is "no real data":
                  *
                  *   live                      -> LiveDataBadge. Every service was read.
                  *   !live, measured > 0       -> a PARTIAL read of REAL data. Neither
                  *                                badge fits. A `MockDataBadge` renders
                  *                                "Demo data for illustration", which is
                  *                                false in the other direction: it calls 3
                  *                                genuinely measured services fake. A live
                  *                                A/B caught this arm reading "Demo" over
                  *                                real AWS data. So no badge — the FLOOR
                  *                                chip, the "N of M" line and the note are
                  *                                the provenance, and the source is named
                  *                                here in text.
                  *   measured === 0            -> nothing was measured at all, and the
                  *                                integration hint is actionable.
                  *
                  * No new badge component is invented for the middle case; the explicit
                  * floor chip beside it already carries the claim. */}
                {alertsData.live ? (
                  <LiveDataBadge
                    live={alertsData.live}
                    source={alertsData.source}
                    detail={`${alertsData.services_measured} of ${alertsData.services_attempted} services read`}
                  />
                ) : alertsData.services_measured > 0 ? (
                  <span className="text-[10px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5">
                    Partial read ({alertsData.source})
                  </span>
                ) : (
                  <MockDataBadge integration="Capacity alerts (AWS Service Quotas + CloudWatch)" />
                )}
              </div>
              <div className="text-[11px] text-slate-600 mt-1 tabular-nums">
                Computed over{' '}
                <span className="font-semibold">
                  {alertsData.services_measured} of {alertsData.services_attempted}
                </span>{' '}
                monitored services
                {alertsUnmeasured !== null && alertsUnmeasured > 0 && (
                  <>
                    {' · '}
                    <span className="font-semibold text-amber-700">
                      {alertsUnmeasured} unmeasured
                    </span>
                  </>
                )}
              </div>
            </div>
            <div className="text-right">
              {alertsComplete ? (
                <span className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700 bg-emerald-50 border border-emerald-100 rounded px-2 py-1">
                  Complete
                </span>
              ) : (
                <span className="text-[10px] font-semibold uppercase tracking-wide text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                  Floor — not an all-clear
                </span>
              )}
            </div>
          </div>

          {/* `alerts.length === 0` and NOT `!alerts`: an empty array is TRUTHY. */}
          {alertsData.alerts.length === 0 && !alertsComplete && (
            <p className="text-[11px] text-amber-800 mt-2 leading-snug">
              No at-risk quota appears above, but {alertsUnmeasured} service(s) could not be
              read — a quota that breached inside one of them cannot appear in this list. Read
              the empty list as &ldquo;nothing at risk among the services we could read&rdquo;.
            </p>
          )}

          {alertsData.unmeasured_services.length > 0 && (
            <div className="mt-2 text-[11px] text-slate-600">
              <span className="font-semibold">Unread:</span>{' '}
              {alertsData.unmeasured_services.join('; ')}
            </div>
          )}

          {/* The `note` itself, rendered rather than discarded. It carries the REASON,
            * which the counts above cannot: which service failed with which AWS error. */}
          {alertsData.note && (
            <p className="text-[11px] text-slate-500 italic mt-2 leading-snug">
              {alertsData.note}
            </p>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-6">
        {/* Main Content: Quota Table */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          {/* Filter Bar */}
          <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
            <div className="flex items-center gap-1 p-0.5 bg-slate-100/80 rounded-lg text-[11px]">
              {(['all', 'bedrock', 'sagemaker', 'lambda', 'cloudwatch', 'iam'] as const).map((svc) => (
                <button
                  key={svc}
                  onClick={() => setFilter(svc)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-all flex items-center gap-1 ${
                    filter === svc ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {svc !== 'all' && <Icon name={SERVICE_ICONS[svc]} className="w-3.5 h-3.5" />}
                  {svc === 'all' ? 'All Services' : SERVICE_LABELS[svc]}
                </button>
              ))}
            </div>
            <div className="text-[11px] text-slate-400">
              {filteredQuotas.length} quota{filteredQuotas.length !== 1 ? 's' : ''}
            </div>
          </div>

          {/* WHY EVERY "REQUEST INCREASE" IN THIS TABLE IS DEAD, ON SCREEN RATHER THAN IN A
              TOOLTIP. One notice above the table rather than one per row: the reason is the
              same for all of them and it is about the caller, not the quota. Rendered only
              when it applies — an admin sees nothing here. A `div`, not a `<p>`: rendered
              paragraphs are capped per file by
              src/tests/test_model_prose_density.test.ts. */}
          {gate.reason && (
            <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
              <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{gate.reason}</span>
            </div>
          )}

          {/* Table */}
          {loading ? (
            <div className="h-64 flex items-center justify-center text-sm text-slate-400">
              Loading quotas...
            </div>
          ) : filteredQuotas.length === 0 ? (
            <div className="h-64 flex items-center justify-center text-sm text-slate-400">
              No quotas found for the selected filter.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left border-b border-slate-100">
                    <th
                      scope="col"
                      className="font-medium pb-2 cursor-pointer hover:text-slate-600"
                      onClick={() => handleSort('service_name')}
                    >
                      Service {sortField === 'service_name' && (sortDirection === 'asc' ? '↑' : '↓')}
                    </th>
                    <th
                      scope="col"
                      className="font-medium pb-2 cursor-pointer hover:text-slate-600"
                      onClick={() => handleSort('quota_name')}
                    >
                      Quota {sortField === 'quota_name' && (sortDirection === 'asc' ? '↑' : '↓')}
                    </th>
                    <th scope="col" className="font-medium pb-2 text-right">
                      Limit
                    </th>
                    <th scope="col" className="font-medium pb-2 text-right">
                      Usage
                    </th>
                    <th
                      scope="col"
                      className="font-medium pb-2 cursor-pointer hover:text-slate-600 min-w-[140px]"
                      onClick={() => handleSort('usage_pct')}
                    >
                      % Used {sortField === 'usage_pct' && (sortDirection === 'asc' ? '↑' : '↓')}
                    </th>
                    <th scope="col" className="font-medium pb-2 text-center">
                      Status
                    </th>
                    <th scope="col" className="font-medium pb-2 text-center">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredQuotas.map((q) => {
                    const status = getStatusFromPct(q.usage_pct);
                    const colors = STATUS_COLORS[status];
                    return (
                      <tr
                        key={`${q.service_code}-${q.quota_code}`}
                        className="border-b border-slate-50 hover:bg-slate-50/50"
                      >
                        <td className="py-2.5 pr-2">
                          <div className="flex items-center gap-1.5">
                            <Icon
                              name={SERVICE_ICONS[q.service_code] ?? 'server-stack'}
                              className="w-4 h-4 text-slate-400"
                            />
                            <span className="font-medium text-slate-700">{q.service_name}</span>
                          </div>
                        </td>
                        <td className="py-2.5 pr-2 text-slate-600 max-w-[200px] truncate" title={q.quota_name}>
                          {q.quota_name}
                        </td>
                        <td className="py-2.5 text-right tabular-nums text-slate-700">
                          {q.value.toLocaleString()}
                        </td>
                        <td
                          className="py-2.5 text-right tabular-nums text-slate-700"
                          title={q.usage_window_seconds ? `Over a ${q.usage_window_seconds}s window` : undefined}
                        >
                          {q.usage === null ? (
                            <span className="text-slate-400">&mdash;</span>
                          ) : (
                            q.usage.toLocaleString()
                          )}
                        </td>
                        <td className="py-2.5 pr-2">
                          <div className="flex items-center gap-2">
                            {/* An unassessed quota gets NO bar and NO percentage. A
                                zero-width bar beside "0%" is what the fabricated 0.0 drew,
                                and it is indistinguishable from a genuinely idle quota. */}
                            <div className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                              {q.usage_pct !== null && (
                                <div
                                  className={`h-full rounded-full ${colors.bar}`}
                                  style={{ width: `${Math.min(q.usage_pct, 100)}%` }}
                                />
                              )}
                            </div>
                            <span
                              className={`text-[11px] font-semibold tabular-nums w-10 text-right ${colors.text}`}
                              title={q.not_assessed_reason ?? q.usage_basis ?? undefined}
                            >
                              {q.usage_pct === null ? '—' : `${q.usage_pct.toFixed(0)}%`}
                            </span>
                          </div>
                        </td>
                        <td className="py-2.5 text-center">
                          {/* The underscore in the raw `not_assessed` enum reached the
                              screen as "NOT_ASSESSED" once the CSS `uppercase` was applied
                              to it. The chip also carries the per-row reason as its title,
                              which is the only place a reader can find out WHICH of the
                              four causes applies to this quota. */}
                          <span
                            className={`text-[9px] font-semibold px-1.5 py-0.5 rounded uppercase tracking-wide ${colors.bg} ${colors.text}`}
                            title={
                              q.usage_pct === null ? notAssessedTitle(q) : q.usage_basis ?? undefined
                            }
                          >
                            {status.replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td className="py-2.5 text-center">
                          {q.adjustable ? (
                            <button
                              onClick={() => handleRequestIncrease(q)}
                              disabled={!gate.allowed}
                              title={gate.reason ?? undefined}
                              className="text-[10px] font-medium text-blue-600 hover:text-blue-700 hover:underline disabled:opacity-50 disabled:no-underline disabled:cursor-not-allowed"
                            >
                              Request Increase
                            </button>
                          ) : (
                            <span className="text-[10px] text-slate-400">Fixed</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Sidebar: At-Risk Panel */}
        <div className="space-y-4">
          {/* At-Risk Quotas */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="text-sm font-semibold text-slate-900">At-Risk Quotas</div>
              {/* The count of RENDERED rows, which on an unmeasured read is 0 — and in
                  rose it read as a measured "0 at risk" verdict. Withheld with the rest. */}
              {quotaCountsShowable ? (
                <span className="text-[10px] font-semibold text-rose-600">
                  {atRiskQuotas.length} quota{atRiskQuotas.length !== 1 ? 's' : ''}
                </span>
              ) : (
                <span className="text-[10px] font-semibold text-slate-400">{NOT_MEASURED}</span>
              )}
            </div>
            {atRiskQuotas.length === 0 ? (
              /* THREE ARMS, AND THE GREEN ONE IS NOW THE HARDEST TO REACH.
                 ──────────────────────────────────────────────────────────────────────────
                 "All quotas within safe limits" was an all-clear over every monitored
                 quota, including the ones whose usage was never compared to anything. In
                 us-east-1 that claimed 92 while only 4 had been assessed. Naming the
                 assessed denominator fixed that — and left a NEW defect that only a
                 failed read could expose.

                 MEASURED CONSEQUENCE: on a degrade the service returns `quotas: []` with
                 `quotas_usage_not_assessed: 0`, which is FALSY, so the caveated arm was
                 skipped and the emerald `check-circle` arm rendered **"All 0 assessed
                 quotas within safe limits"** — an explicit all-clear, in the success
                 colour, produced by a read that measured nothing. An absent `quotasData`
                 (a client-side failure) took the same arm, because `?? 0` made the two
                 indistinguishable.

                 `allClearIsEarned` now requires a COMPLETE read, zero unassessed rows,
                 AND at least one assessed row — the third conjunct is what makes the
                 sentence non-vacuous, since "all 0 ... are within limits" is true of the
                 empty set and says nothing. */
              !quotaCountsShowable ? (
                <div className="py-6 text-center">
                  <Icon name="minus-circle" className="w-8 h-8 mx-auto mb-2 text-slate-400" />
                  <div className="text-sm font-medium text-slate-600">
                    Quota usage was not measured
                  </div>
                  <div className="mt-1 text-[11px] text-slate-500">
                    {quotaAbsence ?? 'No quota was read, so no at-risk count exists.'}
                  </div>
                </div>
              ) : allClearIsEarned(quotasData) ? (
                <div className="text-center py-6 text-sm text-emerald-600">
                  <Icon name="check-circle" className="w-8 h-8 mx-auto mb-2 text-emerald-500" />
                  All {quotasData!.quotas_usage_assessed} assessed quotas within safe limits
                </div>
              ) : (
                <div className="py-6 text-center">
                  <Icon name="minus-circle" className="w-8 h-8 mx-auto mb-2 text-slate-400" />
                  <div className="text-sm text-slate-600">
                    {quotasData!.total_monitored === 0
                      ? 'No quotas were returned for the services that were read'
                      : quotasData!.quotas_usage_assessed > 0
                        ? `All ${quotasData!.quotas_usage_assessed} assessed quotas are within safe limits`
                        : 'No quota usage could be compared to its limit'}
                  </div>
                  {/* THE REASON IS NOT OPTIONAL. An `&&` chain with no true arm renders an
                      EMPTY element, and this arm is reached whenever the all-clear was
                      refused — so a reader would see a refusal with no stated cause, which
                      is a worse state than the false all-clear it replaced. The `else`
                      covers a complete read that simply returned nothing to assess. */}
                  <div className="mt-1 text-[11px] text-slate-500">
                    {quotasData!.quotas_usage_not_assessed > 0 && (
                      <>
                        {quotasData!.quotas_usage_not_assessed} of{' '}
                        {quotasData!.total_monitored} could not be compared to their limit, so
                        this is not an all-clear over them.{' '}
                      </>
                    )}
                    {quotaCountsAreFloors && (
                      <>
                        Only {quotasData!.services_measured} of{' '}
                        {quotasData!.services_attempted} monitored services were read, so this
                        count is a floor.
                      </>
                    )}
                    {quotasData!.quotas_usage_not_assessed === 0 && !quotaCountsAreFloors && (
                      <>
                        The read completed and returned no quota whose usage could be ranked,
                        so there is nothing here to call safe.
                      </>
                    )}
                  </div>
                </div>
              )
            ) : (
              <div className="space-y-2">
                {atRiskQuotas.map((q) => {
                  const status = getStatusFromPct(q.usage_pct);
                  const colors = STATUS_COLORS[status];
                  return (
                    <div
                      key={`${q.service_code}-${q.quota_code}`}
                      className={`p-2.5 rounded-lg border ${
                        status === 'critical' ? 'border-rose-200 bg-rose-50/50' : 'border-amber-200 bg-amber-50/50'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[11px] font-medium text-slate-700 truncate max-w-[180px]" title={q.quota_name}>
                          {q.quota_name}
                        </span>
                        <span className={`text-[11px] font-bold tabular-nums ${colors.text}`}>
                          {q.usage_pct.toFixed(0)}%
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] text-slate-500">{q.service_name}</span>
                        {q.adjustable && (
                          <button
                            onClick={() => handleRequestIncrease(q)}
                            disabled={!gate.allowed}
                            title={gate.reason ?? undefined}
                            className="text-[9px] font-medium text-blue-600 hover:text-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Increase
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Usage Trend (select a service) */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3 gap-2 flex-wrap">
              <div className="text-sm font-semibold text-slate-900">Usage Trend</div>
              {/* This chart's OWN liveness. It is a third read (`governCapacityApi.history`)
                * and its `live` was never consulted, so the page-header badge — bound to the
                * QUOTAS payload — visually covered it. A live quotas read next to a failed
                * history read painted this chart under a green "Live" pill. */}
              {historyData && (
                historyData.live ? (
                  <LiveDataBadge
                    live={historyData.live}
                    source={historyData.source}
                    detail={`${historyData.data_points.length} CloudWatch datapoint(s)`}
                  />
                ) : (
                  <MockDataBadge integration="cloudwatch:GetMetricStatistics for per-service usage history" />
                )
              )}
            </div>
            <select
              value={selectedService ?? ''}
              onChange={(e) => setSelectedService(e.target.value || null)}
              className="w-full text-xs border border-slate-200 rounded px-2 py-1.5 bg-white text-slate-700 focus:outline-none focus:ring-1 focus:ring-indigo-500 mb-3"
            >
              <option value="">Select a service...</option>
              <option value="bedrock">Amazon Bedrock</option>
              <option value="sagemaker">Amazon SageMaker</option>
              <option value="lambda">AWS Lambda</option>
              <option value="cloudwatch">Amazon CloudWatch</option>
              <option value="iam">AWS IAM</option>
            </select>
            {!selectedService ? (
              <div className="h-32 flex items-center justify-center text-[11px] text-slate-400">
                Select a service to view usage trend
              </div>
            ) : historyLoading ? (
              <div className="h-32 flex items-center justify-center text-[11px] text-slate-400">
                Loading trend...
              </div>
            ) : historyData && trendChartData.length > 0 ? (
              <>
                <ResponsiveContainer width="100%" height={120}>
                  <AreaChart data={trendChartData} margin={{ left: 0, right: 0, top: 4, bottom: 0 }}>
                    <defs>
                      <linearGradient id="usageGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#6366f1" stopOpacity={0.3} />
                        <stop offset="100%" stopColor="#6366f1" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis dataKey="date" tick={{ fill: '#94a3b8', fontSize: 9 }} />
                    <YAxis tick={{ fill: '#94a3b8', fontSize: 9 }} width={40} />
                    <Tooltip contentStyle={tooltipStyle} />
                    <Area
                      type="monotone"
                      dataKey="usage"
                      stroke="#6366f1"
                      strokeWidth={2}
                      fill="url(#usageGrad)"
                      name="Usage"
                    />
                  </AreaChart>
                </ResponsiveContainer>
                <div className="flex items-center justify-between mt-2 text-[10px]">
                  <span className="text-slate-500">
                    Trend: <span className={`font-semibold ${
                      historyData.trend === 'increasing' ? 'text-rose-600' :
                      historyData.trend === 'decreasing' ? 'text-emerald-600' : 'text-slate-600'
                    }`}>{historyData.trend}</span>
                  </span>
                  {/* An unmeasured current usage renders as an em dash against the limit, NOT
                      as 0. `current_usage` is nullable because the gauge read uses a 1h
                      CloudWatch window while this series uses 7x24h, so "no current datapoint
                      but a usable trend" is a coherent state - and when no quota row is
                      assessed the service picks a primary quota whose usage is None. Showing
                      "0 / 1,000" there would assert measured zero utilisation, which on a
                      capacity surface reads as headroom that was never confirmed to exist.
                      The limit is NOT nullable and needs no guard. */}
                  <span className="text-slate-400">
                    {historyData.current_usage === null || historyData.current_usage === undefined
                      ? <span title="Current usage was not measured in the gauge window; the limit is measured.">—</span>
                      : historyData.current_usage.toLocaleString()} / {historyData.current_limit.toLocaleString()}
                  </span>
                </div>
              </>
            ) : (
              <div className="h-32 flex items-center justify-center text-[11px] text-slate-400">
                No trend data available
              </div>
            )}
          </div>

          {/* AI Services Focus */}
          <div className="bg-slate-50/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="text-sm font-semibold text-slate-900 mb-2">AI Services Monitored</div>
            <div className="space-y-1.5 text-[11px]">
              <div className="flex items-center gap-2">
                <Icon name="sparkles" className="w-4 h-4 text-indigo-500" />
                <span className="text-slate-600">Bedrock: model invocations, throughput</span>
              </div>
              <div className="flex items-center gap-2">
                <Icon name="cpu-chip" className="w-4 h-4 text-emerald-500" />
                <span className="text-slate-600">SageMaker: endpoints, training jobs</span>
              </div>
              <div className="flex items-center gap-2">
                <Icon name="bolt" className="w-4 h-4 text-amber-500" />
                <span className="text-slate-600">Lambda: concurrent executions</span>
              </div>
              <div className="flex items-center gap-2">
                <Icon name="chart-bar" className="w-4 h-4 text-blue-500" />
                <span className="text-slate-600">CloudWatch: metrics, alarms</span>
              </div>
              <div className="flex items-center gap-2">
                <Icon name="users" className="w-4 h-4 text-purple-500" />
                <span className="text-slate-600">IAM: roles per account</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Request Increase Modal */}
      {showIncreaseModal && selectedQuota && (
        <div className="fixed inset-0 bg-black/30 backdrop-blur-sm flex items-center justify-center z-50">
          <div className="bg-white rounded-xl shadow-xl p-6 max-w-md w-full mx-4">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-slate-900">Request Quota Increase</h3>
              <button
                onClick={() => setShowIncreaseModal(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <Icon name="x-mark" className="w-5 h-5" />
              </button>
            </div>

            {submitResult ? (
              <div className={`p-4 rounded-lg ${
                submitResult.status === 'submitted' || submitResult.status === 'approved'
                  ? 'bg-emerald-50 text-emerald-700'
                  : submitResult.status === 'pending'
                  ? 'bg-amber-50 text-amber-700'
                  : 'bg-rose-50 text-rose-700'
              }`}>
                <div className="font-medium capitalize mb-1">{submitResult.status}</div>
                <div className="text-sm">{submitResult.message}</div>
                <button
                  onClick={() => setShowIncreaseModal(false)}
                  className="mt-4 w-full py-2 bg-white border border-current rounded-lg text-sm font-medium hover:bg-slate-50"
                >
                  Close
                </button>
              </div>
            ) : (
              <>
                <div className="space-y-4">
                  <div>
                    <div className="text-xs text-slate-500 mb-1">Service</div>
                    <div className="text-sm font-medium text-slate-900">{selectedQuota.service_name}</div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500 mb-1">Quota</div>
                    <div className="text-sm font-medium text-slate-900">{selectedQuota.quota_name}</div>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <div className="text-xs text-slate-500 mb-1">Current Limit</div>
                      <div className="text-sm font-medium text-slate-900">{selectedQuota.value.toLocaleString()}</div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 mb-1">Current Usage</div>
                      {/* This number is the justification a human reads before asking AWS
                          to raise a limit, so an unmeasured usage must not render as
                          "0 (0%)" here of all places. */}
                      <div className="text-sm font-medium text-slate-900">
                        {selectedQuota.usage === null ? (
                          <span className="text-slate-400">Not measured</span>
                        ) : (
                          <>
                            {selectedQuota.usage.toLocaleString()}
                            {selectedQuota.usage_pct === null
                              ? ''
                              : ` (${selectedQuota.usage_pct.toFixed(0)}%)`}
                          </>
                        )}
                      </div>
                      {selectedQuota.not_assessed_reason && (
                        <div className="mt-1 text-[10px] leading-snug text-slate-500">
                          {selectedQuota.not_assessed_reason}
                        </div>
                      )}
                    </div>
                  </div>
                  <div>
                    <label className="text-xs text-slate-500 mb-1 block">Requested Limit</label>
                    <input
                      type="number"
                      value={increaseValue}
                      onChange={(e) => setIncreaseValue(e.target.value)}
                      className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      min={selectedQuota.value}
                    />
                  </div>
                  <div>
                    <label className="text-xs text-slate-500 mb-1 block">Justification</label>
                    <textarea
                      value={increaseReason}
                      onChange={(e) => setIncreaseReason(e.target.value)}
                      className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      rows={3}
                      placeholder="Explain why you need this increase..."
                    />
                  </div>
                </div>

                <div className="flex gap-3 mt-6">
                  <button
                    onClick={() => setShowIncreaseModal(false)}
                    className="flex-1 py-2 border border-slate-200 rounded-lg text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                  {/* The role conjunct here does NOT rely on the row buttons above being
                      disabled. Two controls open this modal today and a third would
                      inherit nothing; the button that issues the write carries its own
                      gate, so the write stays gated if an entry point loses its. */}
                  <button
                    onClick={submitIncreaseRequest}
                    disabled={submitting || !increaseValue || !increaseReason || !gate.allowed}
                    title={gate.reason ?? undefined}
                    className="flex-1 py-2 bg-indigo-600 text-white rounded-lg text-sm font-medium hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {submitting ? 'Submitting...' : 'Submit Request'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
