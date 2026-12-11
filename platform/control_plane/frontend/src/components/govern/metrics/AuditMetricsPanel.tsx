/**
 * AuditMetricsPanel — Audit & Incidents' contribution to the shared metric
 * contract. PROPOSED (see metricContract.ts).
 *
 * Shows the incident KPIs (MTTR, open incidents, resolution rate) that feed the
 * scorecard, PLUS the audit-event evidence feed — presented as a log, not as
 * metrics, because it is the examiner trail the metrics are computed from.
 *
 * Uses live audit events from governAuditApi when available; otherwise falls
 * back to mock data.
 *
 * A SUCCESSFUL EMPTY READ IS A MEASURED ZERO. On an account with an empty audit table the
 * feed returns `[]`, so `isLive && liveEvents.length === 0` is the normal, correct state
 * here, not a fallback condition. The array is handed to auditMetricRows as-is
 * (see its header note) and every count renders zero. Passing `undefined` in that
 * case would substitute the mock INCIDENT_SUMMARY under this file's own green badge.
 *
 * NOTE `useIsAuditLive()` IS NOW STRICTER THAN THIS COMMENT USED TO SAY. It used to be
 * true as soon as `GET /govern/audit/events` RETURNED — but that endpoint serves an
 * in-memory buffer at HTTP 200 when its DynamoDB query throws, so the flag reported Live
 * for a read that never touched the audit log. Three reloads of /govern/audit with
 * identical data state were measured producing Live, Demo, Live. The hook now reads the
 * backend's own `live` from `/govern/audit/events/feed`, which is false on the buffer
 * path. The measured-zero behaviour this comment describes is UNCHANGED: a table that
 * answers empty is still `live: true` with zero rows.
 *
 * The badge takes NO `ProvenanceBadge` loading arm, on purpose. A loading arm would label
 * the in-flight state "Pending" while the store is still handing back the seeded
 * AUDIT_EVENTS snapshot — and seeded rows shown under anything other than "Demo" is
 * the lie this component exists to avoid. `MockDataBadge` correctly names what is on
 * screen for as long as the seed is what is on screen.
 *
 * It does have THREE arms, not two, and the third is the one that was missing: the audit
 * table can ANSWER and still hand back demo-seeded rows. Keying the badge off `isLive`
 * alone put "Live · 21 live events" on this panel while the page header said "Demo · 4 of
 * 21 are seed" — see the comment on `badgeState` below. The arm selector is
 * `auditBadgeState`, imported from ../auditLog, which is the single tested implementation
 * of `live && seeded === 0`. Do not re-derive it here.
 *
 * TWO READS, TWO PROVENANCES — THE HEADER BADGE DOES NOT COVER THE OPEN-INCIDENT COUNT
 * ------------------------------------------------------------------------------------
 * This panel now performs a SECOND read: the incident lifecycle store
 * (`GET /api/v1/govern/operations/incidents`), via `useIncidents` — the same store, the
 * same hook family and the same `status !== 'Resolved'` predicate the AI Ops Incidents tab
 * and `OpsOverview` use. Before this, `Open Incidents` was substring-matched out of
 * audit-event action strings and graded `expected 0 / actual 3 / Off Track`, while
 * `/govern/operations/operator?tab=incidents` — reading the real store at the same instant —
 * honestly showed `OPEN INCIDENTS —`. The two surfaces contradicted each other about one
 * quantity, and the fabricated one was the one carrying the verdict.
 *
 * The header `LiveDataBadge` describes the AUDIT API read and nothing else. The open-incident
 * tile carries its own `KpiSource`, bound to the incident store's own `live` flag, because
 * lending one payload's liveness to another payload's number is how a fabricated value gets
 * a green pill. The store read also gets its own `loading && !live` gate rather than joining
 * an OR across both reads — one shared gate across every read on a tab is what made another
 * tab in this module take 84 seconds.
 */
import StatCard from '../StatCard';
import MetricsTable from './MetricsTable';
import { auditContribution, auditEvidenceFeed, summarizeIncidentStore } from './auditMetrics';
import { ragToStatCardVariant, type ComputedMetric } from './metricContract';
import { useAuditEvents, useIsAuditLive, useAuditProvenance, auditBadgeState } from '../auditLog';
import { useIncidents } from '../operations/useIncidents';
import { KpiSource } from '../KpiProvenance';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';

const sevMeta: Record<string, string> = {
  high: 'bg-rose-100 text-rose-700',
  medium: 'bg-amber-100 text-amber-700',
  low: 'bg-slate-100 text-slate-600',
  critical: 'bg-rose-100 text-rose-700',
};

export default function AuditMetricsPanel({ showTrail = true }: { showTrail?: boolean } = {}) {
  // Use live audit events when backend is available
  const liveEvents = useAuditEvents();
  const isLive = useIsAuditLive();
  // THE BADGE IS NOT `isLive`. `isLive` answers "did the audit TABLE answer", which is the
  // right gate for whether to compute over the feed at all. It is the WRONG gate for a green
  // pill: `GET /audit/events/feed` reported `live: true, seeded: 4, measured: 17` on this
  // machine at 22:15 on 2026-10-26, and under `isLive` alone this panel rendered
  // "Live (Audit API) · Audit trail: 21 live events" while the page header four inches above
  // it rendered "Demo · 4 of 21 events are demo seed data" — one feed, two verdicts, on one
  // screen. Four seeded rows were being counted as "live events" and MTTR was derived over
  // them under a measured claim.
  //
  // `auditBadgeState` is the same tested `live && seeded === 0` rule the page header uses, so
  // the two cannot disagree again. The rule is imported, never re-implemented here.
  const auditProvenance = useAuditProvenance();
  const badgeState = auditBadgeState(auditProvenance);

  // READ 2 — the incident LIFECYCLE store, the system of record for "how many are open".
  //
  // `useIncidents` from `../operations/useIncidents` rather than a second fetcher: it already
  // hits `governOperationsApi.incidents()`, already reports the payload's OWN `live` flag,
  // already starts empty instead of seeding, and already distinguishes an unreachable store
  // from a store holding zero (it sets `error` in the catch for exactly that reason). It is
  // also the one of the two same-named hooks that takes no `DataSourceProvider` dependency,
  // so this panel stays mountable anywhere in Govern.
  const {
    loading: incidentsLoading,
    incidents: incidentRows,
    total: incidentTotal,
    isLive: incidentsReachable,
    error: incidentsError,
  } = useIncidents();

  // `reachable` is the payload's own flag, forwarded verbatim. The gate lives in
  // `summarizeIncidentStore` so the row and this tile cannot diverge.
  const incidentStore = {
    rows: incidentRows,
    reachable: incidentsReachable,
    total: incidentTotal,
  };
  const store = summarizeIncidentStore(incidentStore);

  // PER-PANEL in-flight gate, and `loading && !live` rather than bare `loading`: a poll
  // refresh sets `loading` again on a hook that already has a measured answer, and a bare
  // `loading` would flip a measured number back to "Pending" every 30 seconds. `error` is
  // checked too so a FAILED read stops being called "in flight" — the two are different
  // findings and the whole point is that they render differently.
  const incidentStorePending = incidentsLoading && !incidentsReachable && incidentsError === null;

  // Pass BOTH reads, separately. Neither one's liveness may stand in for the other's.
  const contribution = auditContribution(
    'audit-incidents',
    isLive ? liveEvents : undefined,
    incidentStore,
  );
  const rows = contribution.metrics;
  const mttr = rows.find(r => r.id === 'audit.mttr') as ComputedMetric;
  const openIncidents = rows.find(r => r.id === 'audit.open-incidents') as ComputedMetric;
  const evidence = auditEvidenceFeed(6, isLive ? liveEvents : undefined);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold text-slate-900">Incident & Audit Metrics</h3>
        <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-blue-100 text-blue-700">shared scorecard feed</span>
        {/* This badge covers the AUDIT-EVENT read only. It used to be the only provenance on
            the panel while `Open Incidents` was derived from those same events — so a number
            that is really a property of the incident store sat under a pill describing a
            different endpoint. The detail text now names its own scope, and the open-incident
            tile carries its own. */}
        {badgeState === 'live' ? (
          <LiveDataBadge
            source="Audit API"
            live
            detail={
              (liveEvents.length === 0
                ? 'GET /govern/audit/events/feed answered and the log is empty. The evidence feed '
                  + 'below is a measured empty trail, not a missing read.'
                : `Audit trail: ${liveEvents.length} recorded events, none seeded.`)
              + ' This badge covers the audit-event read only — Open Incidents is measured '
              + 'from the incident lifecycle store and carries its own provenance.'
            }
          />
        ) : badgeState === 'seeded' ? (
          /* The table ANSWERED, so the rows below are real rows — but some of them are demo
             seed. Every number on this panel is derived from the whole feed, so the panel is
             badged Demo and names the split. A partial read is not "Live" and it is not
             "no data" either. */
          <MockDataBadge
            integration={`Audit table read, but ${auditProvenance!.seeded} of ${auditProvenance!.total} `
              + 'events carry the demo seed marker. Every metric on this panel is derived over '
              + 'the whole feed, so none of them is a purely measured number.'}
          />
        ) : (
          <MockDataBadge
            integration={auditProvenance?.note
              ?? 'governAuditApi — the audit table was not read, so this panel is showing the static seed'}
          />
        )}
      </div>
      <p className="text-[11px] text-slate-500 max-w-3xl">
        Audit &amp; Incidents owns these operational KPIs; the executive scorecard reads Incident Resolution Time. The audit-event feed below is the examiner trail — evidence the risk and incident metrics are computed from, not a metric itself.
      </p>

      {/* Incident KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        {/* `${mttr.actual} min` printed the string "null min" once MTTR became honestly
            unmeasured. Audit events carry no resolution timestamp, so on the live path there
            is nothing to compute this from - the rag is already 'na', which StatCard renders
            neutrally. */}
        {/* The sub-line's "target ≤ {expected}" named the WRONG figure: `audit.mttr` sets
            `expected: MTTR_TARGET_MIN` and `target: 60% of it`, so it published the plan
            baseline as the target. Same conflation MetricsTable's column header had — see
            that file. Both numbers are shown rather than one renamed, because the reader
            of a board tile wants the stretch target AND the baseline the RAG chip is
            banded against, and they are not the same number. */}
        <StatCard
          label="Incident Resolution (MTTR)"
          value={mttr.actual == null ? '—' : `${mttr.actual} min`}
          variant={ragToStatCardVariant(mttr.rag)}
          sub={
            mttr.actual == null
              ? 'not measured — audit events carry no resolution time'
              : mttr.target != null && mttr.target !== mttr.expected
                ? `expected ≤ ${mttr.expected} min · target ≤ ${mttr.target} min`
                : `expected ≤ ${mttr.expected} min`
          }
        />
        {/* OPEN INCIDENTS — its own tile, because it is the only row here whose number comes
            from a different endpoint and therefore needs its own provenance.

            `value` is `actual == null ? '—' : String(actual)` and the `== null` is
            load-bearing: a measured 0 is falsy, so `actual || '—'` would have printed an em
            dash over a genuine "no incidents are open", which is a real finding and the
            best news this panel can carry. `0 ?? 'x'` keeps the zero; `0 || 'x'` loses it. */}
        <StatCard
          label={openIncidents.label}
          value={openIncidents.actual == null ? '—' : `${openIncidents.actual}`}
          variant={ragToStatCardVariant(openIncidents.rag)}
          sub={
            incidentStorePending ? (
              <span className="flex flex-col gap-0.5">
                <span>reading the incident lifecycle store</span>
                <span className="inline-flex">
                  <PendingDataBadge api="GET /govern/operations/incidents" />
                </span>
              </span>
            ) : (
              <KpiSource
                live={incidentsReachable}
                measured={openIncidents.actual !== null}
                sub={
                  store.open === null
                    ? 'incident store not reachable — no count taken'
                    : `${store.criticalOpen} crit / ${store.highOpen} high`
                      + ` · ${store.resolvedInWindow} resolved (excluded)`
                      + (store.isFloor
                        ? ' · a floor: the store holds more rows than were fetched'
                        : '')
                }
                need="governOperationsApi · GET /govern/operations/incidents"
                unmeasured={
                  'The incident lifecycle store is the system of record for open incidents '
                  + 'and it did not answer, so no count was taken. The tile shows an em dash '
                  + 'rather than a 0, and no verdict is graded against it — "Off Track" from '
                  + 'a failed read is as wrong as "On Track" from one.'
                }
              />
            )
          }
        />
        {/* `(r.actual ?? 0)` rendered a null actual as "0.0%" — an unmeasured rate
            published as a measured total failure, in red, on a board-facing tile. A null
            actual is now an em dash with the row's own `note` as the caption, matching the
            MTTR card above it. */}
        {rows.filter(r => r.id !== 'audit.mttr' && r.id !== 'audit.open-incidents').map(r => (
          <StatCard
            key={r.id}
            label={r.label}
            value={
              r.actual == null
                ? '—'
                : r.unit === '%' ? `${Math.round(r.actual * 1000) / 10}%` : `${r.actual}`
            }
            variant={ragToStatCardVariant(r.rag)}
            sub={
              r.actual == null
                ? 'not measured — audit events carry no resolution state'
                : undefined
            }
          />
        ))}
      </div>

      <MetricsTable metrics={rows} />

      {/* Audit-event evidence feed (log, not metrics). Hidden when the full
          filterable timeline is shown elsewhere (e.g. a dedicated Audit Trail tab). */}
      {showTrail && (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-2.5 border-b border-slate-100 flex items-center gap-2">
          <span className="text-sm font-semibold text-slate-900">Audit Trail</span>
          <span className="text-[9px] text-slate-400">examiner evidence · append-only</span>
        </div>
        <div className="divide-y divide-slate-100">
          {/* A measured-empty trail says so. auditEvidenceFeed no longer substitutes the
              seed for an empty live read, so this branch is reachable and must not render
              as a blank card that reads like a failed load. */}
          {evidence.length === 0 && (
            <div className="px-5 py-4 text-[11px] text-slate-500">
              {isLive
                ? 'The audit log was read and contains no events. Nothing is shown because nothing has been recorded.'
                : 'No audit events available.'}
            </div>
          )}
          {evidence.map(e => (
            <div key={e.id} className="px-5 py-2.5 flex items-start gap-3">
              <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded flex-shrink-0 ${sevMeta[e.severity] ?? sevMeta.low}`}>{e.severity}</span>
              <div className="flex-1 min-w-0">
                <div className="text-[11px] text-slate-700">{e.summary}</div>
                <div className="text-[10px] text-slate-400">{e.ts} · {e.category} · {e.actor}{e.evidence ? ` · ${e.evidence}` : ''}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
      )}
    </div>
  );
}
