/**
 * PolicyObservability — Cedar policy enforcement decisions and audit trail for Govern.
 *
 * Integrates the Secure module's Cedar policy engine observability into Govern views:
 * - Recent policy decisions (ALLOW/DENY with context)
 * - Policy audit events (changes, who made them)
 * - Metrics summary (allow/deny/invocation counts)
 *
 * Data source: policiesApi.getObservability() + policiesApi.getAllAudit()
 *
 * TWO INDEPENDENT READS, TWO INDEPENDENT BADGES. Each panel below binds to its own
 * payload's `live` flag. A single shared `source` state used to badge both on HTTP 200,
 * so a CloudWatch failure that returned zeroed metrics read as measured enforcement.
 */
import { useEffect, useState } from 'react';
import { policiesApi, type PolicyObservabilityResponse, type PolicyAuditEnvelope } from '../../api/client';
import { LiveDataBadge, MockDataBadge } from './DataSourceIndicator';
import {
  isPolicyMetricMeasured,
  policyMetricText,
  policyReadsCaption,
  type PolicyMetricKey,
} from './policyMetricProvenance';
import LiveHeader from './LiveHeader';
import { Icon } from './icons';
import { usePollingKey } from './usePollingKey';

// 'answered' replaces the old 'live'. The distinction is the whole point: the endpoint
// answering (HTTP 200) is not the same as anything having been measured, and conflating
// them is what put `0 allowed / 0 denied / 0 invocations / 0 ERRORS` under a green
// "Live (Policy API)" badge whenever a CloudWatch query failed.
type DataSource = 'loading' | 'answered' | 'demo';

const decisionMeta: Record<string, { label: string; color: string; bgColor: string; dot: string }> = {
  ALLOW: { label: 'Allow', color: '#10b981', bgColor: 'bg-emerald-50 text-emerald-700', dot: '#10b981' },
  DENY: { label: 'Deny', color: '#ef4444', bgColor: 'bg-rose-50 text-rose-700', dot: '#ef4444' },
  UNKNOWN: { label: 'Unknown', color: '#6b7280', bgColor: 'bg-slate-100 text-slate-600', dot: '#6b7280' },
};

const fmtTime = (iso?: string | null) => {
  if (!iso) return '--';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
};

const fmtTimeShort = (iso?: string | null) => {
  if (!iso) return '--';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

interface PolicyObservabilityProps {
  /** If true, display in a compact card format suitable for embedding */
  compact?: boolean;
  /** Number of hours to query */
  hours?: number;
  /** Maximum events to display */
  maxEvents?: number;
}

export default function PolicyObservability({ compact = false, hours = 24, maxEvents = 10 }: PolicyObservabilityProps) {
  const [source, setSource] = useState<DataSource>('loading');
  const [observability, setObservability] = useState<PolicyObservabilityResponse | null>(null);
  // THE WHOLE ENVELOPE, not just the rows: the audit trail is an INDEPENDENT read with its
  // own `live` flag, and collapsing it into a shared `source` is what let one payload's
  // success badge the other. See the note on `live` below.
  const [audit, setAudit] = useState<PolicyAuditEnvelope | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'decisions' | 'audit'>('decisions');

  const pollKey = usePollingKey(60_000);

  useEffect(() => {
    let cancelled = false;

    const fetchData = async () => {
      try {
        const [obsData, auditData] = await Promise.all([
          policiesApi.getObservability(hours, maxEvents * 2),
          policiesApi.getAllAudit(undefined, maxEvents),
        ]);
        if (!cancelled) {
          setObservability(obsData);
          setAudit(auditData);
          // 'answered' — NOT 'live'. HTTP 200 means the endpoint replied; whether anything
          // was MEASURED is a property of each payload's own `live` flag. This line used
          // to read `setSource('live')`, which is how a CloudWatch failure that returned
          // zeroed metrics at 200 ended up badged "Live (Policy API)".
          setSource('answered');
          setError(null);
        }
      } catch (e) {
        if (!cancelled) {
          setSource('demo');
          setError('Policy observability unavailable');
          // Keep any existing data for display
        }
      }
    };

    fetchData();
    return () => { cancelled = true; };
  }, [pollKey, hours, maxEvents]);

  /**
   * TWO payloads, TWO flags. Each panel badges on its OWN read.
   *
   * `source === 'live'` used to drive everything, and it was set on HTTP 200. The backend
   * returned zeroed metrics at 200 on all three of its failure paths, so `/govern/audit`
   * rendered `0 allowed / 0 denied / 0 invocations / 0 ERRORS` beside `Live (Policy API)`
   * — a CloudWatch outage and a genuinely quiet account were the same pixels. Worse, the
   * single flag was shared across the decisions panel and the audit trail, so one
   * payload's success badged the other.
   */
  const answered = source === 'answered';
  const decisionsLive = observability?.live === true;
  const auditLive = audit?.live === true;
  const events = observability?.events ?? [];
  const auditEvents = audit?.events ?? [];

  /**
   * NO ZERO DEFAULT. This was `?? { deny_count: 0, allow_count: 0, invocations: 0,
   * errors: 0 }` — four fabricated zeros standing in for "nothing was read", which is the
   * defect in miniature.
   */
  const metrics = observability?.metrics ?? null;
  const measured = observability?.metrics_measured ?? null;

  // ONE implementation of the render rule, shared with policies/PolicyAuditLog.tsx. See
  // ./policyMetricProvenance for why it is not an inline ternary.
  const metricText = (key: PolicyMetricKey): string => policyMetricText(metrics, measured, key);
  /** The floor statement that must travel with `live`. */
  const readsCaption = policyReadsCaption(observability);

  if (compact) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center gap-2.5 mb-3">
          <Icon name="shield-check" className="w-4 h-4 text-blue-600" strokeWidth={2} />
          <h3 className="text-sm font-semibold text-slate-900">Cedar Policy Decisions</h3>
          <LiveDataBadge
            live={decisionsLive}
            source="Cedar"
            detail={readsCaption ?? undefined}
          />
          {source === 'demo' && <MockDataBadge integration="Policy Engine" />}
        </div>

        {source === 'loading' ? (
          <div className="h-16 flex items-center justify-center text-xs text-slate-400">Loading...</div>
        ) : events.length > 0 ? (
          <div className="space-y-2">
            {events.slice(0, 5).map((evt, i) => {
              const meta = decisionMeta[evt.decision] || decisionMeta.UNKNOWN;
              return (
                <div key={evt.id || i} className="flex items-center gap-2 text-[11px]">
                  <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: meta.dot }} />
                  <span className={`px-1.5 py-0.5 rounded font-semibold ${meta.bgColor}`}>{meta.label}</span>
                  <span className="text-slate-600 truncate flex-1">{evt.span_name || evt.reason}</span>
                  <span className="text-slate-400 whitespace-nowrap">{fmtTimeShort(evt.timestamp)}</span>
                </div>
              );
            })}
            <div className="pt-2 border-t border-slate-100 flex justify-between text-[10px]">
              <span className="text-emerald-600">{metricText('allow_count')} allowed</span>
              <span className="text-rose-600">{metricText('deny_count')} denied</span>
              <span className="text-slate-400">{metricText('invocations')} total</span>
            </div>
          </div>
        ) : (
          <div className="text-[11px] text-slate-500 bg-slate-50 rounded-lg px-3 py-2">
            {decisionsLive
              ? 'No policy decisions in the window - a measured zero.'
              : (observability?.note || error || 'Policy decisions were not measured.')}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mb-6 rounded-2xl border border-blue-200/70 bg-gradient-to-br from-blue-50/50 via-white to-white p-4 shadow-sm">
      <LiveHeader
        live={decisionsLive}
        label="Cedar Policy Observability"
        caption={`policy enforcement decisions from AgentCore · last ${hours}h`}
        autoRefresh
        right={answered && metrics ? (
          <span className="flex items-center gap-3 text-[11px]">
            <span className="text-emerald-600"><span className="font-semibold tabular-nums">{metricText('allow_count')}</span> allowed</span>
            <span className="text-rose-600"><span className="font-semibold tabular-nums">{metricText('deny_count')}</span> denied</span>
            {/* Label kept honest: this is allow+deny DECISIONS, not request invocations. */}
            <span className="text-slate-500"><span className="font-semibold tabular-nums">{metricText('invocations')}</span> decisions</span>
            {/* `metrics.errors !== null` — never `> 0`. `null > 0` is false so the old test
                silently hid the field, and had it ever been non-null-but-zero the same
                expression would have hidden a measured zero. */}
            {metrics.errors !== null && <span className="text-amber-600 font-medium">{metrics.errors} errors</span>}
          </span>
        ) : undefined}
      />

      {/* Tab switcher */}
      <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl mb-4 w-fit" role="tablist">
        {(['decisions', 'audit'] as const).map(tab => (
          <button
            key={tab}
            role="tab"
            aria-selected={activeTab === tab}
            onClick={() => setActiveTab(tab)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
              activeTab === tab ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
          >
            {tab === 'decisions' ? 'Enforcement Decisions' : 'Audit Trail'}
          </button>
        ))}
      </div>

      {/* Decisions panel */}
      {activeTab === 'decisions' && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="flex items-center gap-2.5 mb-3">
            <h4 className="text-sm font-semibold text-slate-900">Recent Policy Decisions</h4>
            <LiveDataBadge live={decisionsLive} source="Cedar Policy Engine" detail={readsCaption ?? undefined} />
            {source === 'demo' && <MockDataBadge integration="AgentCore Policy Engine" />}
          </div>

          {source === 'loading' ? (
            <div className="h-24 flex items-center justify-center text-xs text-slate-400">Loading...</div>
          ) : events.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left">
                    <th scope="col" className="font-medium pb-2 w-20">Decision</th>
                    <th scope="col" className="font-medium pb-2">Reason</th>
                    <th scope="col" className="font-medium pb-2">Policy</th>
                    <th scope="col" className="font-medium pb-2">Gateway</th>
                    <th scope="col" className="font-medium pb-2">When</th>
                  </tr>
                </thead>
                <tbody>
                  {events.slice(0, maxEvents).map((evt, i) => {
                    const meta = decisionMeta[evt.decision] || decisionMeta.UNKNOWN;
                    return (
                      <tr key={evt.id || i} className={i > 0 ? 'border-t border-slate-100' : ''}>
                        <td className="py-2 pr-2">
                          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${meta.bgColor}`}>
                            {meta.label}
                          </span>
                        </td>
                        <td className="py-2 pr-2 text-slate-700 max-w-[300px] truncate" title={evt.reason}>
                          {evt.reason || evt.span_name || '--'}
                        </td>
                        <td className="py-2 pr-2 text-slate-500 font-mono text-[10px] max-w-[150px] truncate">
                          {evt.determining_policies || '--'}
                        </td>
                        <td className="py-2 pr-2 text-slate-500">
                          {evt.gateway_id || '--'}
                        </td>
                        <td className="py-2 text-slate-500 whitespace-nowrap">
                          {fmtTime(evt.timestamp)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
              <span className="text-amber-500 mt-0.5"><Icon name="exclamation-triangle" className="w-4 h-4" /></span>
              <div>
                <div className="font-medium text-slate-600">{decisionsLive ? 'No policy decisions in the window (measured zero)' : 'Policy decisions were not measured'}</div>
                <div className="text-[11px] mt-0.5">
                  {decisionsLive
                    ? 'Cedar policy enforcement decisions will appear here when agents make tool/resource requests.'
                    : (error || 'Connect the AgentCore policy engine to see live enforcement data.')}
                </div>
              </div>
            </div>
          )}

          {/* Tools summary */}
          {decisionsLive && events.length > 0 && (
            <div className="mt-4 pt-3 border-t border-slate-100">
              <div className="text-[10px] text-slate-400 uppercase tracking-wide mb-2">Tool Access Summary</div>
              <div className="flex flex-wrap gap-2">
                {(() => {
                  const allowedTools = new Set<string>();
                  const deniedTools = new Set<string>();
                  events.forEach(evt => {
                    if (evt.allowed_tools) evt.allowed_tools.split(',').forEach(t => allowedTools.add(t.trim()));
                    if (evt.denied_tools) evt.denied_tools.split(',').forEach(t => deniedTools.add(t.trim()));
                  });
                  return (
                    <>
                      {Array.from(allowedTools).slice(0, 5).map(tool => (
                        <span key={`allow-${tool}`} className="text-[10px] px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                          <Icon name="check" className="w-3 h-3 inline mr-1" />{tool}
                        </span>
                      ))}
                      {Array.from(deniedTools).slice(0, 5).map(tool => (
                        <span key={`deny-${tool}`} className="text-[10px] px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">
                          <Icon name="no-symbol" className="w-3 h-3 inline mr-1" />{tool}
                        </span>
                      ))}
                    </>
                  );
                })()}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Audit trail panel */}
      {activeTab === 'audit' && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="flex items-center gap-2.5 mb-3">
            <h4 className="text-sm font-semibold text-slate-900">Policy Change Audit Trail</h4>
            {/* The audit trail's OWN flag. It used to share the decisions panel's. */}
            <LiveDataBadge
              live={auditLive}
              source="Policy API"
              detail={audit ? `${audit.measured} of ${audit.attempted} reads measured${audit.count_is_floor ? ' - count is a floor' : ''}` : undefined}
            />
            {source === 'demo' && <MockDataBadge integration="AgentCore Policy API" />}
          </div>

          {source === 'loading' ? (
            <div className="h-24 flex items-center justify-center text-xs text-slate-400">Loading...</div>
          ) : auditEvents.length > 0 ? (
            <div className="space-y-2">
              {auditEvents.slice(0, maxEvents).map((evt, i) => {
                const actionColor = evt.action_taken === 'enforced' ? 'text-rose-600 bg-rose-50 border-rose-200' : 'text-amber-600 bg-amber-50 border-amber-200';
                return (
                  <div
                    key={evt.event_id || i}
                    className="flex items-start gap-3 p-3 rounded-lg bg-slate-50/80 border border-slate-100 hover:bg-slate-50 transition"
                  >
                    <div className="w-8 h-8 rounded-lg bg-slate-200 flex items-center justify-center flex-shrink-0">
                      <Icon name="document-check" className="w-4 h-4 text-slate-600" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium text-slate-900">{evt.policy_name}</span>
                        <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border uppercase ${actionColor}`}>
                          {evt.action_taken}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                          {evt.rule_type}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600 mt-1 truncate" title={evt.details}>
                        {evt.details || evt.target}
                      </div>
                      <div className="flex items-center gap-3 mt-1.5 text-[10px] text-slate-400">
                        <span><Icon name="user" className="w-3 h-3 inline mr-1" />{evt.caller || 'system'}</span>
                        <span><Icon name="calendar" className="w-3 h-3 inline mr-1" />{fmtTime(evt.timestamp)}</span>
                        <span className="font-mono">{evt.resource_id}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
              <span className="text-blue-500 mt-0.5"><Icon name="information-circle" className="w-4 h-4" /></span>
              <div>
                <div className="font-medium text-slate-600">{auditLive ? 'No policy changes in the window (measured zero)' : 'The policy audit store was not read'}</div>
                <div className="text-[11px] mt-0.5">
                  {auditLive
                    ? 'Policy creation, activation, and enforcement events will appear here.'
                    : (error || 'Connect the AgentCore policy engine to see audit data.')}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Metrics summary card.
       *
       * GATED ON `answered`, NOT ON `live`. Hiding the whole card on a failed read hides
       * the DEGRADE: the panel simply loses four tiles and the reader has no way to tell
       * a quiet account from an unreadable one. The tiles now stay and read an em dash,
       * with the three-bucket read count and the backend's own note underneath.
       *
       * Each number comes from `metricText`, which keys off `metrics_measured` — so a
       * MEASURED ZERO renders as a real `0` while an unmeasured one renders as a dash.
       * Those two states used to be the same pixels. */}
      {answered && metrics && (
        <div className="mt-4">
          <div className="grid grid-cols-4 gap-3">
            <div className="bg-white/80 backdrop-blur-sm rounded-lg border border-slate-200/60 p-3 text-center">
              <div className={`text-2xl font-bold tabular-nums ${isPolicyMetricMeasured(metrics, measured, 'allow_count') ? 'text-emerald-600' : 'text-slate-400'}`}>{metricText('allow_count')}</div>
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">Allowed</div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-lg border border-slate-200/60 p-3 text-center">
              <div className={`text-2xl font-bold tabular-nums ${isPolicyMetricMeasured(metrics, measured, 'deny_count') ? 'text-rose-600' : 'text-slate-400'}`}>{metricText('deny_count')}</div>
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">Denied</div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-lg border border-slate-200/60 p-3 text-center">
              {/* Renamed from "Invocations". The backend's note is explicit that this is
                  the sum of allow + deny DECISIONS, not request invocations, and Cedar is
                  on no request path in this product — so "invocations" overstated what the
                  number even counts, on top of being a possibly-unmeasured zero. */}
              <div className={`text-2xl font-bold tabular-nums ${isPolicyMetricMeasured(metrics, measured, 'invocations') ? 'text-slate-700' : 'text-slate-400'}`}>{metricText('invocations')}</div>
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">Decisions</div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-lg border border-slate-200/60 p-3 text-center">
              {/* Always an em dash: nothing in AWS publishes a policy evaluation error
                  count, so the `0` this tile used to show was a literal that no read ever
                  wrote to. Kept visible and explicitly unmeasured rather than deleted, so
                  the gap is disclosed instead of disappearing. */}
              <div className={`text-2xl font-bold tabular-nums ${isPolicyMetricMeasured(metrics, measured, 'errors') ? 'text-amber-600' : 'text-slate-400'}`}>{metricText('errors')}</div>
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">Errors</div>
            </div>
          </div>
          <div className="text-[10px] text-slate-400 mt-2 leading-relaxed">
            {readsCaption}
            {observability?.region ? ` · ${observability.region}` : ''}
            {observability?.note ? ` — ${observability.note}` : ''}
            {!decisionsLive && ' An em dash here means the read failed or was skipped, not that the count is zero.'}
          </div>
        </div>
      )}
    </div>
  );
}
