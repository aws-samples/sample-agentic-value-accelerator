/**
 * HealthEvents — the AWS Health feed, rendered as its own feed and nothing else.
 *
 * ## Why this file exists
 *
 * `governHealthApi.events()` has been fully written in `api/client.ts` (with a complete
 * `AwsHealthEventsResponse` type and a docblock explaining the honesty gate) and had
 * ZERO consumers. The only other mention of `governHealthApi` anywhere under `src/` was
 * a comment recommending this endpoint as the substitute for the empty operations
 * `changes` table — advice the codebase gave itself and never took. Meanwhile it is one
 * of the few operations sources on this account that is both live AND non-empty.
 *
 * ## The thing this component must never do
 *
 * AWS Health events are AWS's events about AWS. They carry **no owner, no severity, no
 * timeline and no resolution time**. So they must never be:
 *   - added to an AVA incident count,
 *   - added to any MTTR/MTTD denominator,
 *   - shown as "your incidents".
 * They are rendered here as a separately labelled feed with that stated on the surface,
 * so a reader cannot mistake the two. Anyone mounting this panel elsewhere inherits that
 * framing because the framing lives in the component, not the call site.
 *
 * ## The honesty gate: `source` is read BEFORE any count
 *
 * `source === 'subscription-required'` means the account has no Business/Enterprise
 * Support plan and AWS therefore refuses the call. That is "WE ARE NOT PERMITTED TO
 * LOOK", which is a completely different statement from "nothing is wrong". The payload
 * still carries `total_events: 0` in that case, so a component that read the count first
 * would paint an all-clear over an entitlement gap. Every branch below tests `source`
 * and then `live` before a single number reaches the DOM.
 *
 * `open_issue_count` is a lower bound, not a total: the backend derives it from the
 * capped `recent_events` SAMPLE, while `total_events` is a server-side aggregation over
 * the whole window. Whenever the sample is smaller than the window total the count wears
 * a `FloorCountBadge`, and a 0 is never painted green — a sampled zero is not proof of
 * zero.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
} from 'recharts';
import {
  governHealthApi,
  type AwsHealthEventsResponse,
  type AwsHealthEvent,
} from '../../../api/client';
import { Icon } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { MiniStatCard } from '../StatCard';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { FloorCountBadge } from '../RegionCoverageBadge';
import LiveHeader from '../LiveHeader';
import { tooltipStyle } from '../mockData';

// ────────────────────────────────────────────────────────────────────────────────
// Hook
// ────────────────────────────────────────────────────────────────────────────────

export interface UseAwsHealthEventsResult {
  loading: boolean;
  data: AwsHealthEventsResponse | null;
  error: string | null;
  /** The PAYLOAD's own `live` flag. Never "the request succeeded". */
  live: boolean;
  refetch: () => void;
}

/**
 * Fetch AWS Health events for a window.
 *
 * Deliberately a local hook rather than an addition to `useOperationsApi.ts`: the
 * `useApiHook` factory there is module-private (not exported), and this panel is meant to
 * be mountable anywhere in Govern — including outside `DataSourceProvider`, which
 * `useApiHook` requires via `useDataSources()` and which throws when absent. So this
 * follows the same contract by hand and takes no context dependency.
 *
 * The contract copied verbatim from `useApiHook`: `live` comes from the payload's own
 * `live` key and defaults to FALSE when the key is missing. A resolved promise is not
 * evidence of live data.
 *
 * Fourteen hook names already collide across five files in this directory with opposite
 * contracts — `useOperationsApi.ts` calls the API, while `useOpsLiveData.ts`,
 * `useAlerts.ts`, `useSLAData.ts` and `useIncidents.ts` export same-named hooks that
 * sleep and set mock or empty data. This hook takes a name that exists nowhere else so
 * that no future import can pick up the wrong one by accident, and it lives in the same
 * file as its only consumer so the import specifier cannot drift.
 */
export function useAwsHealthEvents(days = 30): UseAwsHealthEventsResult {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsHealthEventsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const mountedRef = useRef(true);

  const refetch = useCallback(() => {
    setLoading(true);
    setError(null);
    governHealthApi
      .events(days)
      .then((result) => {
        if (!mountedRef.current) return;
        setData(result);
        setLive(Boolean(result?.live));
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        setData(null);
        setLive(false);
        setError(err instanceof Error ? err.message : 'Unknown error');
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
  }, [days]);

  useEffect(() => {
    mountedRef.current = true;
    refetch();
    return () => {
      mountedRef.current = false;
    };
  }, [refetch]);

  return { loading, data, error, live, refetch };
}

// ────────────────────────────────────────────────────────────────────────────────
// Presentation helpers
// ────────────────────────────────────────────────────────────────────────────────

const CATEGORY_LABEL: Record<string, string> = {
  issue: 'Issue',
  scheduledChange: 'Scheduled change',
  accountNotification: 'Notification',
};

/** No green anywhere. An AWS Health event is neither good news nor an AVA alarm. */
const CATEGORY_COLOR: Record<string, string> = {
  issue: '#f59e0b',              // amber-500 — a disruption AWS is reporting
  scheduledChange: '#0ea5e9',    // sky-500   — a planned change coming at you
  accountNotification: '#94a3b8', // slate-400 — neither
};

const categoryLabel = (c: string) => CATEGORY_LABEL[c] ?? c;
const categoryColor = (c: string) => CATEGORY_COLOR[c] ?? '#94a3b8';

const STATUS_STYLE: Record<string, string> = {
  open: 'bg-amber-50 text-amber-700 border-amber-200',
  upcoming: 'bg-sky-50 text-sky-700 border-sky-200',
  closed: 'bg-slate-50 text-slate-500 border-slate-200',
};

/** Null-safe timestamp. Renders NOT_MEASURED rather than "Invalid Date" or an epoch. */
function fmtTime(iso?: string | null): string {
  if (!iso) return NOT_MEASURED;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return NOT_MEASURED;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Shared card chrome so the panel looks identical wherever it is mounted. */
function Shell({
  children,
  right,
  className = '',
}: {
  children: ReactNode;
  right?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 ${className}`}
    >
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2.5">
          <div className="p-1.5 rounded-lg bg-sky-50 border border-sky-100">
            <Icon name="hospital" className="w-4 h-4 text-sky-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">AWS Health events</h3>
            <p className="text-xs text-slate-500">
              AWS's own notices about this account — service disruptions, scheduled changes
              and account notifications.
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
 * The standing disclaimer. Rendered in every populated state, not just once at the top of
 * some page, because this panel is designed to be mounted next to AVA's own incident and
 * change surfaces where the confusion would be costly.
 */
function NotAnIncidentFeed() {
  return (
    <div className="mt-4 flex items-start gap-2 text-[11px] text-slate-500 border-t border-slate-200/70 pt-3">
      <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
      <span>
        These are AWS's events about AWS. They carry no owner, no severity and no
        resolution time, so they are <strong className="font-semibold">not</strong> counted
        into AVA's incident total and <strong className="font-semibold">not</strong> used in
        any MTTR denominator.{' '}
        <span className="inline-flex align-middle">
          <NotMeasuredChip title="AWS Health events have no owner, severity or MTTR. Those fields do not exist on this feed — they are not missing values AVA failed to collect." />
        </span>
      </span>
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────────
// Component
// ────────────────────────────────────────────────────────────────────────────────

export interface HealthEventsProps {
  /** Look-back window in days. Backend clamps to 1..90. */
  days?: number;
  /** Max sample rows to table before collapsing to a "showing n of m" line. */
  maxRows?: number;
  className?: string;
}

/**
 * HealthEvents — mount anywhere; takes no required props.
 */
export function HealthEvents({ days = 30, maxRows = 8, className = '' }: HealthEventsProps) {
  const { loading, data, error, live, refetch } = useAwsHealthEvents(days);
  const [showAll, setShowAll] = useState(false);

  // ── 1. Loading ────────────────────────────────────────────────────────────────
  if (loading && !data) {
    return (
      <Shell className={className}>
        <div className="animate-pulse space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-16 bg-slate-200 rounded-lg" />
            ))}
          </div>
          <div className="h-28 bg-slate-200 rounded-lg" />
        </div>
      </Shell>
    );
  }

  // ── 2. The request itself failed ──────────────────────────────────────────────
  // Distinct from "AWS refused" below: this is AVA's own call not completing, and it
  // must not borrow the entitlement copy, which would blame the support plan wrongly.
  if (error || !data) {
    return (
      <Shell className={className} right={<LiveDataBadge source="AWS Health" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">AWS Health could not be read.</p>
            <p className="text-slate-500">
              <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">
                GET /govern/health/events
              </code>{' '}
              did not return a result{error ? `: ${error}` : '.'}
            </p>
            <p className="text-slate-500">
              No event count is shown, because none was measured. This is a failed read, not
              a quiet account.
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
      </Shell>
    );
  }

  // ── 3. `source` is read BEFORE any count ──────────────────────────────────────
  // `subscription-required` still ships `total_events: 0`. Rendering that 0 would turn
  // "we are not allowed to look" into "no events" — the exact lie this branch prevents.
  if (data.source === 'subscription-required') {
    return (
      <Shell
        className={className}
        right={
          <LiveDataBadge
            source="AWS Health (Business or Enterprise Support required)"
            live={false}
          />
        }
      >
        <div className="flex items-start gap-3 p-4 rounded-lg bg-amber-50/70 border border-amber-200">
          <Icon name="lock-closed" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
          <div className="text-xs space-y-1.5">
            <p className="font-medium text-amber-900">
              AWS Health requires Business or Enterprise Support. AVA cannot read this
              account's events.
            </p>
            <p className="text-amber-800/80">
              The AWS Health API is gated on the support plan, so AWS refuses the call
              outright. That is an entitlement gap, not an all-clear — deliberately no event
              count is shown here, because none was measured.
            </p>
            {data.note && <p className="text-amber-700/70 text-[11px]">{data.note}</p>}
          </div>
        </div>
        <NotAnIncidentFeed />
      </Shell>
    );
  }

  // ── 4. Any other non-live answer ('unavailable-fallback', or a payload that simply
  //       does not claim liveness). Also silent about counts.
  if (!live) {
    return (
      <Shell className={className} right={<LiveDataBadge source="AWS Health" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="no-symbol" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">
              AWS Health did not answer for this account.
            </p>
            <p className="text-slate-500">
              The payload reported <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">
                source: {data.source}
              </code>{' '}
              and did not claim live data, so its counts are withheld rather than shown as
              zeros.
            </p>
            {data.note && <p className="text-slate-500 text-[11px]">{data.note}</p>}
          </div>
        </div>
        <NotAnIncidentFeed />
      </Shell>
    );
  }

  // ── 5. Live. Only now may a number be rendered. ───────────────────────────────
  const sample = data.recent_events ?? [];
  const categories = data.by_category ?? [];
  // The sample is capped server-side. Whenever it is smaller than the aggregated window
  // total, everything derived from it (open issues, distinct services) is a floor.
  const sampleIsPartial = sample.length < data.total_events;
  const distinctServices = new Set(
    sample.map((e) => e.service).filter((s): s is string => Boolean(s))
  ).size;

  const rows: AwsHealthEvent[] = showAll ? sample : sample.slice(0, maxRows);

  // Verbatim for the shipped 30-day window; parameterised only if a caller narrows it,
  // so the sentence never claims a window it did not query.
  const emptyCopy =
    data.window_days === 30
      ? 'AWS reported no events affecting this account in the last 30 days.'
      : `AWS reported no events affecting this account in the last ${data.window_days} days.`;

  return (
    <Shell
      className={className}
      right={
        <div className="flex items-center gap-2">
          <LiveDataBadge source="AWS Health" live={live} />
          <button
            type="button"
            onClick={refetch}
            className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded transition-colors"
            title="Re-read AWS Health"
          >
            <Icon name="arrow-path" className="w-3.5 h-3.5" />
          </button>
        </div>
      }
    >
      <LiveHeader
        live={live}
        label="Live · AWS Health"
        caption={`GET /govern/health/events · ${data.window_days}d window · global (us-east-1) endpoint`}
      />

      {data.total_events === 0 ? (
        /* A live, measured zero. Stated as a measurement — with the window and the
         * permission named — rather than an empty table the reader has to interpret. */
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="check-badge" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">{emptyCopy}</p>
            <p className="text-slate-500">
              The Health API answered and returned an empty window, so this is a measured
              zero rather than a missing read. It will populate when AWS opens an issue,
              schedules a change, or posts an account notification touching a service this
              account uses.
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* Literal grid classes — StatCardGrid interpolates `grid-cols-${n}`, which
              Tailwind never emits, so it ships an unstyled grid. */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <MiniStatCard
              label="Events in window"
              value={data.total_events.toLocaleString()}
              variant="default"
              title={`Server-side aggregation (DescribeEventAggregates) over the full ${data.window_days}-day window. This is the authoritative total.`}
              sub={`${data.window_days}d · all categories`}
            />
            <MiniStatCard
              label="Open issues (sample)"
              // Measured, so it renders. Never success/danger: a zero here is a zero in a
              // capped sample, which is not proof that nothing is open.
              value={data.open_issue_count.toLocaleString()}
              variant={data.open_issue_count > 0 ? 'warning' : 'default'}
              title="Open events in the 'issue' category found WITHIN the returned sample only. A lower bound on open issues, not the window total."
              sub={
                <span className="inline-flex items-center gap-1">
                  lower bound
                  <FloorCountBadge
                    truncated={sampleIsPartial}
                    scanned={sample.length}
                    noun="events"
                  />
                </span>
              }
            />
            <MiniStatCard
              label="Services in sample"
              value={distinctServices > 0 ? distinctServices.toLocaleString() : NOT_MEASURED}
              variant="default"
              title="Distinct AWS services named by the sampled events. Sample-scoped, so also a lower bound."
              sub={
                <span className="inline-flex items-center gap-1">
                  of {sample.length} sampled
                  <FloorCountBadge
                    truncated={sampleIsPartial}
                    scanned={sample.length}
                    noun="events"
                  />
                </span>
              }
            />
            <MiniStatCard
              label="Severity / MTTR"
              // Not "0" and not a colour. These fields do not exist on this feed.
              value={NOT_MEASURED}
              variant="muted"
              title="AWS Health events carry no severity and no resolution time. There is nothing to measure, so nothing is shown."
              sub={<NotMeasuredChip title="Not a gap in AVA's collection — the AWS Health event shape has no severity or MTTR field." />}
            />
          </div>

          {categories.length > 0 && (
            <div className="mt-5">
              <div className="flex items-center gap-2 mb-1">
                <h4 className="text-xs font-semibold text-slate-700">By category</h4>
                <span
                  className="text-[10px] text-slate-400 cursor-help"
                  title="From DescribeEventAggregates — authoritative window counts, not derived from the sample below."
                >
                  authoritative window counts
                </span>
              </div>
              <ResponsiveContainer width="100%" height={Math.max(96, categories.length * 38)}>
                <BarChart
                  data={categories.map((c) => ({
                    name: categoryLabel(c.category),
                    count: c.count,
                  }))}
                  layout="vertical"
                  margin={{ top: 4, right: 24, left: 8, bottom: 4 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                  <XAxis type="number" tick={{ fontSize: 10, fill: '#64748b' }} allowDecimals={false} />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={120}
                    tick={{ fontSize: 10, fill: '#475569' }}
                  />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="count" name="events" radius={[0, 4, 4, 0]} barSize={14}>
                    {categories.map((c) => (
                      <Cell key={c.category} fill={categoryColor(c.category)} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}

          <div className="mt-5">
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="flex items-center gap-2">
                <h4 className="text-xs font-semibold text-slate-700">Most recently updated</h4>
                <FloorCountBadge
                  truncated={sampleIsPartial}
                  scanned={sample.length}
                  noun="events"
                />
              </div>
              <span className="text-[10px] text-slate-400">
                {rows.length === sample.length
                  ? `${sample.length} sampled of ${data.total_events.toLocaleString()} in window`
                  : `showing ${rows.length} of ${sample.length} sampled`}
              </span>
            </div>

            {sample.length === 0 ? (
              /* by_category counted events but DescribeEvents returned no sample rows.
                 Say that, rather than rendering an empty table that reads as "no events"
                 while the tile above says otherwise. */
              <p className="text-xs text-slate-500 p-3 rounded-lg bg-slate-50 border border-slate-200">
                The window aggregate counted {data.total_events.toLocaleString()} event
                {data.total_events === 1 ? '' : 's'}, but no individual event records came
                back in the sample, so there is nothing to list here.
              </p>
            ) : (
              <div className="overflow-x-auto -mx-1">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-200">
                      <th className="px-2 py-1.5 font-semibold">Service</th>
                      <th className="px-2 py-1.5 font-semibold">Category</th>
                      <th className="px-2 py-1.5 font-semibold">Event type</th>
                      <th className="px-2 py-1.5 font-semibold">Region</th>
                      <th className="px-2 py-1.5 font-semibold">Status</th>
                      <th className="px-2 py-1.5 font-semibold">Started</th>
                      <th className="px-2 py-1.5 font-semibold">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((e, i) => {
                      const status = e.status_code ?? '';
                      return (
                        <tr
                          key={`${e.event_type_code ?? 'event'}-${e.region ?? 'global'}-${e.start_time ?? i}-${i}`}
                          className="hover:bg-slate-50/70"
                        >
                          <td className="px-2 py-1.5 font-medium text-slate-800 whitespace-nowrap">
                            {e.service ?? NOT_MEASURED}
                          </td>
                          <td className="px-2 py-1.5 whitespace-nowrap">
                            {e.event_type_category ? (
                              <span className="inline-flex items-center gap-1 text-[10px] text-slate-600">
                                <span
                                  className="w-1.5 h-1.5 rounded-full"
                                  style={{ background: categoryColor(e.event_type_category) }}
                                />
                                {categoryLabel(e.event_type_category)}
                              </span>
                            ) : (
                              <span className="text-slate-400">{NOT_MEASURED}</span>
                            )}
                          </td>
                          <td
                            className="px-2 py-1.5 text-slate-600 font-mono text-[10px] max-w-[22rem] truncate"
                            title={e.event_type_code ?? undefined}
                          >
                            {e.event_type_code ?? NOT_MEASURED}
                          </td>
                          <td className="px-2 py-1.5 text-slate-500 whitespace-nowrap">
                            {e.region ?? NOT_MEASURED}
                          </td>
                          <td className="px-2 py-1.5 whitespace-nowrap">
                            {status ? (
                              <span
                                className={`inline-block text-[10px] px-1.5 py-0.5 rounded border ${
                                  STATUS_STYLE[status] ??
                                  'bg-slate-50 text-slate-500 border-slate-200'
                                }`}
                              >
                                {status}
                              </span>
                            ) : (
                              <span className="text-slate-400">{NOT_MEASURED}</span>
                            )}
                          </td>
                          <td className="px-2 py-1.5 text-slate-500 whitespace-nowrap">
                            {fmtTime(e.start_time)}
                          </td>
                          <td className="px-2 py-1.5 text-slate-500 whitespace-nowrap">
                            {fmtTime(e.last_updated_time)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {sample.length > maxRows && (
              <button
                type="button"
                onClick={() => setShowAll((s) => !s)}
                className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:text-indigo-700"
              >
                <Icon name={showAll ? 'chevron-up' : 'chevron-down'} className="w-3 h-3" />
                {showAll ? 'Show fewer' : `Show all ${sample.length} sampled events`}
              </button>
            )}
          </div>

          {data.note && (
            <p className="mt-3 text-[11px] text-slate-500 flex items-start gap-1.5">
              <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
              {data.note}
            </p>
          )}
        </>
      )}

      <NotAnIncidentFeed />
    </Shell>
  );
}

export default HealthEvents;
