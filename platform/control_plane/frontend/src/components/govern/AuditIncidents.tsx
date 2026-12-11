/**
 * Audit & Incidents — three PERSONA workspaces over one set of audit surfaces.
 *
 * WHAT CHANGED AND WHY
 * --------------------
 * This page used to be ONE URL that rendered everything in one scroll. Measured in the real
 * UI at 1440x1000 on 2026-10-27 (Playwright, host Vite on :3000, `/govern/audit?tab=trail`):
 *
 *   - the scroll container (`MAIN.overflow-y-auto`) was **4250px** tall against a 1000px
 *     viewport;
 *   - the page's OWN view switcher — the `role="tablist"` that chooses between Metrics,
 *     Audit Trail and Evidence — sat at **y=2640px**, i.e. 1,640px BELOW the fold. The
 *     primary navigation of the page was not on screen when the page opened, and could only
 *     be found by scrolling past five full-height panels;
 *   - **28 API requests** fired on that one arrival. Five of them were this page's own, and
 *     only ONE (`/govern/audit/events/feed`) is read by the Audit Trail view. The other four
 *     — `trail/ai-activity`, `ctlake/ai-activity`, `policies/observability/events`,
 *     `policies/audit/all` — belonged to panels mounted unconditionally above the switcher,
 *     so every reader paid for every panel regardless of what they came for. The policy read
 *     alone is a measured 1.55s that does not cache.
 *
 * So the hub is now three workspace URLs, one per persona who actually reads it:
 *
 *   /govern/audit/operator    the analyst working the trail — what happened, what needs review
 *   /govern/audit/assurance   the auditor / GRC analyst evidencing it
 *   /govern/audit/executive   leadership — "I need the state of it", and SUB-SECOND READS ONLY
 *
 * and `/govern/audit` is a zero-fetch persona chooser. This is deliberately the same shape as
 * `OperationsLanding.tsx` — the same accent vocabulary (operator indigo, assurance emerald,
 * executive blue), the same `TABS`/`WORKSPACES` registry, the same derived-from-URL active
 * view, and the same cross-workspace `?tab=` guard. Read that file for the reasoning behind
 * the shape; this docblock covers only what is specific to audit.
 *
 * AI Ops carries a `builder` persona that audit deliberately does not: that workspace is
 * scoped to resource-level attribution of an engineer's own agents, and nobody arrives at an
 * audit trail asking that. So AI Ops' builder SKY accent stays unclaimed here, while executive
 * BLUE is claimed, because it means the same persona in both modules.
 *
 * Do not restate AI Ops' workspace count or ordering here. It has already drifted once — this
 * docblock said "three persona ids" and "AI Ops' third accent" while a fourth workspace was
 * being added in the other file, and an ordinal is exactly the kind of claim that goes stale
 * silently because nothing imports it. Name the workspace, never its index.
 *
 * THE LATENCY BUDGET IS PART OF THE LAYOUT, AND IT IS THE EXECUTIVE WORKSPACE'S ONE HARD RULE
 * -------------------------------------------------------------------------------------------
 * The leadership workspace is SUB-SECOND READS ONLY, because a slow read anywhere in a
 * workspace poisons every later click in it through threadpool saturation (a 40-token anyio
 * pool behind ONE uvicorn worker). Admission is decided by measurement, never by whether a
 * surface sounds like a leadership question. `EXECUTIVE_RULINGS` below is the single place
 * every ruling and its method is written down, `executiveAdmissions()` derives the admitted set
 * from it, and a gate holds that the workspace mounts exactly that set — so no surface can be
 * promoted onto this page without a ruling that admits it.
 *
 * THE TRAP: AN EXTERNAL CURL CANNOT SEE A PRE-WARMED ENDPOINT'S COLD PATH
 * ----------------------------------------------------------------------
 * `posture` answers in 25-50ms from outside the container and reads as the cheapest surface in
 * the module. That reading is an ARTEFACT: the backend pre-warms `govern/audit/posture` from
 * inside the container every 150s against a 300s TTL, so a casual external request only ever
 * observes the warm entry. Two measurements of mine, both 2026-10-27, show what is underneath:
 *
 *   * five consecutive host curls of `govern/audit/posture` returned
 *     11.914s / 0.025s / 0.053s / 0.032s / 0.065s. The first is the cold path, and 11.9s is
 *     the same magnitude as the 12.9s pair recorded at `cache_prewarm.py:267`;
 *   * `docker compose logs backend | grep pre-warm` shows the sweep is NOT winning its TTL
 *     race. Sweep 174 logged `cycle 334s (sweep 184.1s + interval 150s) >= the 300s TTL floor`
 *     at ERROR — "those caches are now cold for 34s of every cycle" — and sweeps 173 and 177
 *     logged `thin` at 97% and 82% of the floor. Sweep 176 named `govern/audit/posture 62.5s`
 *     as its own slowest member.
 *
 * So "pre-warmed" does not mean sub-second here. It means USUALLY fast, with a 12s-62s tail
 * whenever the sweep loses. The AI Ops gate puts it exactly: a prewarmed read is not a
 * sub-second read, it is a read that is usually fast. Every pre-warmed surface is therefore
 * EXCLUDED from the leadership workspace, and `EXECUTIVE_RULINGS` records that reasoning per
 * row rather than leaving it to be re-derived.
 *
 * WHAT CLEARS THE BAR: ONE READ, MEASURED 17 TIMES
 * -----------------------------------------------
 * `govern/audit/events/feed` is ABSENT from the pre-warm plan, so every observation of it is a
 * true cold read and there is no warm/cold illusion to see through. Seventeen host curls on
 * 2026-10-27 spanned 0.027s to 0.516s — no sample over 0.52s. It is a DynamoDB query with no
 * AWS fan-out, and it is the ONLY audit read that is sub-second unconditionally rather than
 * contingently. It is also a single call in `auditLog.ts` (`loadRemote`), not a
 * `Promise.all` over several, so nothing in this workspace can be held up by a sibling read —
 * the barrier defect this repo has hit three times cannot occur where there is one read.
 *
 * The second executive tab, `readiness`, issues ZERO fetches. It renders `EXECUTIVE_RULINGS`:
 * the admission ledger, so the reader who asks "what is leadership not being shown" gets the
 * answer with its measurement instead of having to notice a gap. A zero-fetch tab cannot
 * violate the sub-second rule, which is why the ledger lives in the workspace rather than
 * being a note about a workspace that does not exist.
 *
 * `metrics` lives in the OPERATOR workspace. Its `operations/incidents` read measured 4.180s
 * cold then 0.036s warm on consecutive host curls, against a 30s TTL on the pre-warmer's SLOW
 * tier — i.e. cold most of the time it is read, by design. The operator workspace carries no
 * latency contract (the AI Ops operator workspace deliberately holds 24-70s reads), so a slow
 * read is admissible there in a way it is not on a leadership page, and MTTR / open incidents /
 * resolution rate is operational content anyway.
 *
 * NO NEW AGGREGATE, AND NO WORKSPACE-LEVEL BADGE
 * ----------------------------------------------
 * This file computes no number and renders no liveness badge of its own. Every view badges its
 * own sources, because that is the only place liveness can be stated accurately — these
 * surfaces read nine different AWS services and are independently live or seeded.
 *
 * ONE FEED, ONE VERDICT — AND THE DEFECT THIS RESTRUCTURE FOUND
 * ------------------------------------------------------------
 * The page header and `AuditMetricsPanel` were previously fixed to select their badge arm from
 * the shared tested rule `auditBadgeState` (`live && seeded === 0`), because they had rendered
 * two different verdicts about one feed. That fix did NOT reach the Event Trend card inside
 * the Audit Trail view, which still keyed its badge off bare `isLive`. Measured on the live
 * feed at 2026-10-27: `GET /govern/audit/events/feed` returns
 * `{live: true, seeded: 4, measured: 17, total: 21}`, so `auditBadgeState` says `'seeded'`
 * while bare `isLive` says live — and the real UI rendered **"Demo" at y=75** and
 * **"Live (Audit API)" at y=2854**, 2,779px apart in the same scroll container, both about the
 * same 21 rows, with the Live badge's own detail text counting all 21 as measured.
 *
 * Splitting panels across workspaces would have spread that defect wider rather than fixing
 * it, so the badge is now ONE component — `AuditFeedBadge` below. There is exactly one
 * implementation of the feed verdict in this file and it reads `auditBadgeState`. Two personas
 * cannot show two verdicts about this feed because there is no second place to write one.
 */

import { useEffect, useMemo, useState, useCallback, type ReactNode } from 'react';
import { Link, useSearchParams, Navigate } from 'react-router-dom';
import { Icon, type IconName } from './icons';
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar,
} from 'recharts';
import { AUDIT_EVENTS, tooltipStyle } from './mockData';
import {
  useAuditEvents, useIsAuditLive, useAuditProvenance, auditBadgeState,
  useUnpersistedAuditIds, isUnpersistedAuditEvent,
} from './auditLog';
import DataSourceIndicator, { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import UnifiedGuide, { AUDIT_GUIDE } from './UnifiedGuide';
import EmptyState from './EmptyState';
import Drawer from './Drawer';
import AuditMetricsPanel from './metrics/AuditMetricsPanel';
import LiveAiActivity from './LiveAiActivity';
import LiveCtLakeActivity from './LiveCtLakeActivity';
import CandidateIncidents from './CandidateIncidents';
import PolicyObservability from './PolicyObservability';
import MaskedIdentity from './MaskedIdentity';
import CoreBadge from './CoreBadge';
import { DataSourceInfo, getPageDataSources } from './DataSourceInfo';
import NonRepudiationPosture from './audit/NonRepudiationPosture';
import AgentSec05Conformance from './audit/AgentSec05Conformance';
import AgentTraceExplorer from './audit/AgentTraceExplorer';
import AgentSessionExplorer from './audit/AgentSessionExplorer';

type AuditEvent = typeof AUDIT_EVENTS[0];

/**
 * TraceViewerModal — per-event detail. Deliberately carries NO span timeline.
 *
 * This modal used to synthesise four spans (user_input 12ms, guardrail_check
 * 45ms, model_inference 1.2s, output_filter 23ms) with statuses derived from the
 * event's own category/severity, alongside a hardcoded region and model id, and
 * render the result as a measured trace. Nothing in it was measured. AVA has no
 * per-hop span data for audit events, so the modal now states that instead of
 * inventing a timeline, and shows only fields the event itself carries.
 */
function TraceViewerModal({ event, onClose }: { event: AuditEvent; onClose: () => void }) {
  // The only trace handle we actually hold is the free-text reference recorded
  // with the event (e.g. "trace #a9f2"). Shown verbatim — never recomposed into
  // an id that looks resolvable, and never resolved against a tracing backend.
  const traceRef = event.evidence ?? null;

  // Event-sourced only. Region and model id used to be hardcoded here.
  const metadata: { label: string; value: ReactNode }[] = [
    { label: 'Agent', value: event.agent ?? 'System' },
    { label: 'Actor', value: <MaskedIdentity identity={event.actor} /> },
    { label: 'Timestamp', value: event.ts },
    { label: 'Category', value: event.category },
  ];

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={onClose} />
      <div className="relative bg-white/95 backdrop-blur-sm rounded-xl shadow-lg border border-slate-200/60 w-full max-w-2xl mx-4 max-h-[80vh] overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200/60">
          <div>
            <h3 className="text-lg font-semibold text-slate-900">Event Trace</h3>
            <p className="text-xs text-slate-500 font-mono">{event.id}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 rounded-lg hover:bg-slate-100 flex items-center justify-center text-slate-400 hover:text-slate-600" aria-label="Close">
            <Icon name="x-mark" className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Honest replacement for the former synthesised span timeline. */}
          <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-slate-200 flex items-center justify-center text-slate-500 flex-shrink-0">
                <Icon name="information-circle" className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-semibold text-slate-900">No trace data available for this event</div>
                <p className="text-xs text-slate-600 mt-1">
                  AVA holds no per-hop span data for audit events — agent spans live in CloudWatch and are exposed
                  separately by <span className="font-mono text-[11px] text-slate-700">GET /api/v1/govern/agentcore/traces</span>.
                </p>
              </div>
            </div>
          </div>

          <div>
            <h4 className="text-sm font-semibold text-slate-900 mb-3">Trace Reference</h4>
            {traceRef ? (
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-sm font-mono text-slate-900">{traceRef}</div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Recorded with the event as free text. Not a resolvable link — no tracing backend is queried from this view.
                </div>
              </div>
            ) : (
              <div className="p-3 bg-slate-50 rounded-lg text-sm text-slate-500">
                No trace reference was recorded for this event.
              </div>
            )}
          </div>

          <div>
            <h4 className="text-sm font-semibold text-slate-900 mb-3">Event Fields</h4>
            <div className="grid grid-cols-2 gap-3">
              {metadata.map(({ label, value }) => (
                <div key={label} className="p-3 bg-slate-50 rounded-lg">
                  <div className="text-[10px] uppercase tracking-wide text-slate-400">{label}</div>
                  <div className="text-sm text-slate-900 font-medium mt-0.5">{value}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * exportEvidenceBundle — downloads the on-screen audit event as JSON.
 *
 * This export makes NO integrity claim, by design. It used to attach
 * `attestation: { signedBy: 'AVA Platform', algorithm: 'SHA-256', hash }` where
 * the hash was 32 bytes from crypto.getRandomValues() — a random number handed
 * to an auditor as a cryptographic digest. A browser-computed hash would be the
 * same defect in a new costume: it would only cover data the browser itself just
 * assembled, so it proves nothing about what the platform recorded. The
 * synthesised `traceReference` (made-up trace id, hardcoded region) and
 * `cloudTrail` block (invented eventName and source IP) are gone for the same
 * reason — the provenance note below could not be true while they were present.
 *
 * `live` comes from useIsAuditLive(), which is now a statement that the audit TABLE
 * answered — not merely that the HTTP call returned. That distinction matters most here:
 * an exported record is handed to an auditor, and the old flag would have labelled a row
 * served from the backend's in-memory buffer as having come from the audit log.
 */
/**
 * The bundle's CONTENT, split out from the download so the provenance logic is testable.
 *
 * The provenance block is the only part of this module an auditor reads as a claim, and it
 * was previously only reachable through a `Blob` + anchor click — i.e. only in a DOM. There
 * is no jsdom in this project's vitest environment, so the arm that matters most (an
 * unpersisted row on a live feed) had no gate at all. Pure function, no side effects, no
 * `new Date()` beyond the export stamp.
 */
export function buildEvidenceBundle(event: AuditEvent, live: boolean, persisted: boolean = true) {
  const bundle = {
    exportedAt: new Date().toISOString(),
    format: 'AVA Audit Event Export v2 (unattested)',
    event: {
      id: event.id,
      timestamp: event.ts,
      category: event.category,
      severity: event.severity,
      summary: event.summary,
      actor: event.actor,
      agent: event.agent ?? null,
      action: event.action,
      evidence: event.evidence ?? null,
      decisionContext: event.decisionContext ?? null,
    },
    provenance: {
      whatThisIs:
        'A client-side export of one audit event exactly as displayed in the AVA Govern UI. Every field above is copied verbatim from the on-screen record; nothing is derived, enriched, or inferred.',
      whatThisIsNot:
        'Not a tamper-evident attestation. There is no signature, no integrity digest, and no chain of custody. Treat it as a screenshot in JSON form.',
      integrityVerification:
        'Integrity-verified evidence requires a server-side digest signed over the stored record at write time. That capability does not exist in AVA yet, so no integrity claim is made here.',
      // THE UNPERSISTED ARM IS CHECKED FIRST, and it has to be.
      //
      // `live` describes the FEED — whether the audit table answered. It says nothing about
      // THIS row. An event appended from the Handoff Workspace whose POST failed stays on
      // screen (deliberately — see appendAuditEvent) and is prepended to the same list the
      // backend rows are in. Under the old two-arm ternary, exporting that row while the feed
      // was live produced "Control-plane audit log: GET /api/v1/govern/audit/events" — a JSON
      // file handed to an auditor, asserting a source it had never reached. That is the
      // single worst thing this function can do, and `live` could not detect it: the feed
      // genuinely WAS live.
      recordSource: !persisted
        ? 'NOT PERSISTED. This event was recorded in the browser and the control-plane audit log has NOT confirmed storing it — the POST either failed or had not returned when this file was written. It exists in one browser session. It is not a recorded audit event and nothing on the server will corroborate it.'
        : live
          ? 'Control-plane audit log: GET /api/v1/govern/audit/events.'
          : 'Static demo seed. The control-plane audit log was not reachable when this view loaded, so the UI — and therefore this export — is showing seeded illustrative data, not a recorded event.',
    },
  };

  return bundle;
}

/** Downloads the bundle above. Side effects only — the content rules live in the builder. */
function exportEvidenceBundle(event: AuditEvent, live: boolean, persisted: boolean = true) {
  const bundle = buildEvidenceBundle(event, live, persisted);
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `audit-event-${event.id}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const catBg: Record<string, string> = {
  guardrail:   'bg-blue-50 text-blue-700 border-blue-200',
  incident:    'bg-rose-50 text-rose-700 border-rose-200',
  approval:    'bg-emerald-50 text-emerald-700 border-emerald-200',
  deployment:  'bg-violet-50 text-violet-700 border-violet-200',
  config:      'bg-slate-50 text-slate-700 border-slate-200',
  enforcement: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  a2a:         'bg-cyan-50 text-cyan-700 border-cyan-200',
  // A fleet-control action: kill switch arm/disarm, or one of the five fleet controls.
  // Amber rather than another cool hue because these are the only events in the log that
  // record somebody STOPPING agents, and they should not read as routine traffic. This
  // map is `Record<string, string>`, so a backend category missing from it resolves to
  // `undefined` and renders an unstyled badge - it does not fail a build. Keep in sync
  // with AuditCategory in backend/src/models/govern_audit.py.
  control_action: 'bg-amber-50 text-amber-800 border-amber-300',
};

const sevBg: Record<string, string> = {
  low:      'bg-slate-100 text-slate-600',
  medium:   'bg-amber-100 text-amber-700',
  high:     'bg-rose-100 text-rose-700',
  critical: 'bg-rose-200 text-rose-900',
};

type CatFilter = 'all' | keyof typeof catBg;
type SevFilter = 'all' | keyof typeof sevBg;

/**
 * Bucket the audit-event feed into the 30 calendar days ending at `latestDay`.
 *
 * Exported and pure so both halves can be tested: a MEASURED ZERO day must render as a
 * real `0`, and an unanchorable feed must render nothing at all rather than thirty
 * invented zeros.
 *
 * This replaces `RISK_TREND_30D`, a pure sine formula (deleted from mockData — see the
 * note there) that was plotted as "30-Day Event Trend" with no card badge, so it inherited
 * the page's Live header. Its two series were trigonometric.
 *
 * The two series here are the only ones an AuditEvent supports: a count of events per day,
 * and a count of those whose severity is critical or high. "Guardrail hits" and
 * "violations" are not fields an audit event carries, which is why the old chart had to
 * invent them.
 *
 * WINDOW: 30 days ending at `latestDay` (the newest day present in the data), NOT 30 days
 * ending today. Anchoring on today would paint a month of false zeros whenever the newest
 * event is old — and `new Date()` is not a measurement of this feed.
 *
 * FLOOR: the audit API caps the list it returns, so a truncated feed undercounts the
 * earliest days in the window. The card states that; these counts are a floor, not a total.
 */
export function bucketEventsByDay(
  events: readonly { ts: string; severity: string }[],
  latestDay: string,
): { dailyTrend: { day: string; events: number; severe: number }[]; daysWithEvents: number } {
  if (!latestDay) return { dailyTrend: [], daysWithEvents: 0 };
  const end = new Date(`${latestDay}T00:00:00Z`);
  // An unparseable newest day means the window has no anchor. WITHHOLD the chart rather
  // than fall back to `new Date()` and publish 30 zeros nobody measured.
  if (Number.isNaN(end.getTime())) return { dailyTrend: [], daysWithEvents: 0 };

  const byDay = new Map<string, { events: number; severe: number }>();
  for (const e of events) {
    const day = e.ts.slice(0, 10);
    const cur = byDay.get(day) ?? { events: 0, severe: 0 };
    cur.events += 1;
    if (e.severity === 'critical' || e.severity === 'high') cur.severe += 1;
    byDay.set(day, cur);
  }

  const out: { day: string; events: number; severe: number }[] = [];
  for (let i = 29; i >= 0; i -= 1) {
    const d = new Date(end);
    d.setUTCDate(d.getUTCDate() - i);
    const key = d.toISOString().slice(0, 10);
    const hit = byDay.get(key);
    // `?? 0` not `|| 0`: a genuine 0 must survive, and a day inside a read window with no
    // events IS a measured zero.
    out.push({ day: key.slice(5), events: hit?.events ?? 0, severe: hit?.severe ?? 0 });
  }
  // Distinct days the feed actually covers, so the card states the real span instead of
  // implying thirty days of history.
  return { dailyTrend: out, daysWithEvents: out.filter(r => r.events > 0).length };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// THE SURFACE REGISTRY
// ═══════════════════════════════════════════════════════════════════════════════════════

export type AuditView =
  | 'trail'
  | 'candidates'
  | 'ai-activity'
  | 'posture'
  | 'conformance'
  | 'traces'
  // Added 2026-10-30. The session rung between agent and trace, over
  // govern/agentcore/sessions, which groups the SAME span set `traces` reads.
  | 'sessions'
  | 'policy'
  | 'evidence'
  | 'ct-lake'
  | 'metrics'
  // Added 2026-10-27 with the EXECUTIVE workspace. The admission ledger: which audit surfaces
  // a sub-second workspace can carry, which it cannot, and the measurement behind each
  // ruling. It is the only view that issues ZERO fetches, which is also why it can sit on a
  // workspace with a latency contract without being measured against it.
  | 'readiness';

export type AuditWorkspaceId = 'operator' | 'assurance' | 'executive';

interface AuditTabConfig {
  id: AuditView;
  label: string;
  icon: IconName;
  /** The workspace a bare `?tab=<id>` belongs to — the CANONICAL home of this view. */
  workspace: AuditWorkspaceId;
  /**
   * The measured read cost, as a sentence naming its METHOD. Rendered in the tab's tooltip
   * and on the chooser, so the latency budget is visible to a reader rather than being a
   * fact only this file's docblock knows. A number without its method is how
   * `govern/audit/posture` looked like the cheapest surface in the module at 25ms.
   */
  cost: string;
}

/**
 * The flat registry of every surface in the hub. Single source of truth for `?tab=`
 * validation, the surface count printed by the chooser, and the view -> workspace routing
 * used by every deep link into this module.
 *
 * `workspace` is the view's CANONICAL home, which matters because `trail` is mounted TWICE:
 * in the operator workspace, which owns it, and in the executive workspace as a second mount
 * point. A bare `/govern/audit?tab=trail` has to resolve to exactly one place, and for a
 * filterable, searchable, drill-into-a-row trail that place is the operator workspace — the
 * same pattern AI Ops uses for `oncall` and `changes`, which appear on its executive workspace
 * without moving their canonical home. `auditHubHref` reads this field, so a view can be moved
 * between workspaces by editing one line here without stranding any of the dozen in-app links
 * into this module.
 *
 * `readiness` is the executive workspace's OWN surface and the only view canonically homed
 * there.
 *
 * Three of them — `posture`, `conformance`, `traces` — ALSO remain
 * served on their own standalone routes (`/govern/audit/posture` and siblings), because those
 * URLs are linked from elsewhere in the app and a restructure that 404s an existing link is
 * not an improvement. Those three render the same component in both places; only the wrapper
 * differs (see AuditEmbedLayout).
 */
export const TABS: AuditTabConfig[] = [
  // ── Operator ──────────────────────────────────────────────────────────────────────────
  {
    id: 'trail',
    label: 'Audit Trail',
    icon: 'list-bullet',
    workspace: 'operator',
    // The one genuinely cheap read in the module, and the only one I can call cheap
    // honestly: `audit/events/feed` is ABSENT from the backend pre-warm plan, so an
    // isolated curl does observe its real cost. It is a DynamoDB query with no AWS fan-out.
    cost: 'audit/events/feed — ABSENT from the pre-warm plan, so every observation is a true cold read: 17 host curls on 2026-10-27 spanned 27ms to 516ms with no sample over 0.52s; 581ms under a concurrent sweep',
  },
  {
    id: 'candidates',
    label: 'Candidate Incidents',
    icon: 'fire',
    workspace: 'operator',
    // 463ms was an isolated cold read; it is not the WORST cold read. Three host curls spaced
    // 65s apart (past the 60s TTL, and this key is absent from the pre-warm plan, so each is
    // genuinely cold) returned 0.066s / 4.405s / 0.765s on 2026-10-27.
    cost: 'trail/ai-activity — 60s TTL, absent from the pre-warm plan. Three deliberately-cold host curls 65s apart on 2026-10-27: 0.066s / 4.405s / 0.765s. 463ms isolated cold, 35ms warm. Re-measured after the backend recreate: 0.608s then 0.029s/0.031s',
  },
  {
    id: 'ai-activity',
    label: 'AI Service Activity',
    icon: 'cloud',
    workspace: 'operator',
    // Same cache key as `candidates` (`trail:ai:{region}:{hours}:{per_source}` in
    // govern_trail_service.py), so whichever is opened second is free inside the 60s TTL.
    cost: 'trail/ai-activity — shares the Candidate Incidents cache key, so the same measurement applies: 0.066s / 4.405s / 0.765s on three cold host curls 65s apart, 35ms warm inside the 60s TTL',
  },
  // ── Assurance ─────────────────────────────────────────────────────────────────────────
  {
    id: 'posture',
    label: 'Non-Repudiation Posture',
    icon: 'finger-print',
    workspace: 'assurance',
    cost: 'audit/posture — 12.9s COLD / 0.1s warm per cache_prewarm.py:267, and I observed the cold path directly: five consecutive host curls on 2026-10-27 returned 11.914s then 0.025s / 0.053s / 0.032s / 0.065s. The pre-warm sweep is NOT winning its TTL race (one sweep logged ERROR at cycle 334s against a 300s floor), so the warm 25-50ms reading is an artefact with a 12s tail',
  },
  {
    id: 'conformance',
    label: 'AGENTSEC05 Conformance',
    icon: 'clipboard-document-check',
    workspace: 'assurance',
    // VERIFIED in the backend rather than inferred: `get_conformance()` calls `self._measure()`
    // (govern_audit_posture_service.py), which is `get_or_load("audit:posture:measure:...",
    // _POSTURE_TTL=300, ...)` — the SAME entry `/posture` populates. So conformance is as warm
    // as posture is and no warmer, and it is itself absent from the pre-warm plan.
    cost: 'audit/conformance — shares posture’s `audit:posture:measure` cache entry (get_conformance calls _measure), so it inherits posture’s cold path. Five host curls on 2026-10-27: 0.061s / 0.072s / 0.230s / 0.110s / 4.395s. Absent from the pre-warm plan in its own right',
  },
  {
    id: 'traces',
    label: 'Agent Trace Explorer',
    icon: 'share',
    workspace: 'assurance',
    cost: 'agentcore/traces — multi-second on BOTH reads, so it is not a caching artefact: 7.797s then 5.803s on consecutive host curls at days=7 on 2026-10-27. 3.4s (days=6) to 10.4s (days=7) isolated earlier; 16.1s under sweep. Absent from the pre-warm plan, so every arrival pays it',
  },
  {
    id: 'sessions',
    label: 'Agent Session Explorer',
    icon: 'user-group',
    workspace: 'assurance',
    // Measured by me over HTTP on 2026-10-30 against the rebuilt container, not inferred.
    cost: 'agentcore/sessions — 11.117s COLD then 0.026s on consecutive host curls at days=7, limit=500 on 2026-10-30. It issues NO AWS call of its own: it reads the same `agentcore:traces:{region}:{days}:{limit}` entry the Agent Trace Explorer fills, so its cold cost IS the span query and the two surfaces share one cache. Proven in the same run: `traces` at the identical days+limit answered 0.023s immediately after this endpoint had filled the entry. So whichever of the pair is opened first pays ~11s and the second is free, and neither is in the pre-warm plan',
  },
  {
    id: 'policy',
    label: 'Policy Decisions',
    icon: 'scale',
    workspace: 'assurance',
    // The route is `/api/v1/policies/observability/events` — NOT under the `/govern/` prefix.
    // Worth spelling out: it is the one audit surface whose read is not a Govern route, so it
    // is absent from the Govern pre-warm plan for a structural reason rather than an oversight.
    cost: 'policies/observability/events (NOT a /govern/ route, so the Govern pre-warm plan could never cover it) — 11.450s on the first host curl of the session, then 2.721s / 1.860s, so it is uncached and does not reach sub-second on a re-hit; 1.55s isolated earlier, 3.3s under sweep',
  },
  {
    id: 'evidence',
    label: 'Evidence',
    icon: 'document-text',
    workspace: 'assurance',
    cost: 'data-sources/status — 40.1s / 27.3s per cache_prewarm.py:194; the pre-warmer’s own log named this row its SLOWEST member at 56.8s and 93.9s on two sweeps on 2026-10-27. Host curls saw 0.995s then 0.114s off the warm entry, which is the artefact, not the cost',
  },
  {
    id: 'ct-lake',
    label: 'Activity Denominators',
    icon: 'circle-stack',
    workspace: 'assurance',
    cost: 'ctlake/ai-activity — a BILLED CloudTrail Lake query behind a 1h TTL. DELIBERATELY NOT re-measured on 2026-10-27, because a cache-busting read is a second billed query; 2.5s under sweep is the figure on record. Absent from the pre-warm plan',
  },
  {
    id: 'metrics',
    label: 'Incident Metrics',
    icon: 'chart-bar-square',
    workspace: 'operator',
    // Not on the leadership workspace, and the reason is a measurement rather than taste. It
    // was briefed for one once, on an isolated 28-68ms for `operations/incidents` — which was
    // a warm-cache hit. `cache_prewarm.py:219` records the pair as 24.0s / 28.5s against a 30s
    // TTL in the SLOW tier (warmed on sweep 1 and every 4th sweep after), so this read is cold
    // most of the time it is taken. Re-measured 2026-10-27: 4.180s then 0.036s on consecutive
    // host curls, which is the same shape — a multi-second cold path behind a warm entry too
    // short-lived for the 150s sweep to hold.
    //
    // `AuditMetricsPanel` calls `useIncidents()` UNCONDITIONALLY (there is no prop that skips
    // it), so this surface cannot be made cheap by configuring it.
    cost: 'audit/events/feed 27-516ms (never pre-warmed, so a true cold read) + operations/incidents 4.180s cold / 0.036s warm measured 2026-10-27, and 24.0s COLD / 28.5s per cache_prewarm.py:219, slow tier against a 30s TTL. The 4.180s is SUPERSEDED: after the backend was recreated at ~15:5x with _TTL_FLEET raised 60s->600s it answered 0.158s/0.034s/0.034s, so that reading was platform contention. The surface stays off the leadership workspace on the structural ground - a 30s TTL cannot be held hot by a 150s sweep - not on the superseded number. See EXECUTIVE_RULINGS',
  },
  {
    id: 'readiness',
    label: 'Executive Readiness',
    icon: 'clock',
    workspace: 'executive',
    // The one view with no read at all. Stated as a method rather than a shrug: the component
    // below contains no useEffect, no `Api.` call and no `fetch(`, and it renders only
    // EXECUTIVE_RULINGS, a module constant.
    cost: 'zero-fetch — this view issues no read of any kind, verified by source: the component holds no useEffect, no Api call and no fetch, and renders only the EXECUTIVE_RULINGS constant. It is therefore not measured against the sub-second contract because there is nothing to measure',
  },
];

/**
 * THE EXECUTIVE ADMISSION LEDGER — every audit surface, its measured read cost, and whether a
 * sub-second workspace can carry it.
 *
 * ONE ROW PER `AuditView`, admitted or not. That totality is the point and it is gated: a new
 * surface cannot be added to `TABS` without a ruling, and a surface cannot be mounted on the
 * executive workspace without a ruling that ADMITS it. The previous version of this constant
 * listed only the six worst exclusions, which meant four surfaces had no recorded ruling at
 * all and the admitted set was implicit.
 *
 * THE CONTRACT: sub-second reads only, because a slow read anywhere in a workspace poisons
 * every later click in it through threadpool saturation.
 *
 * THE RULE THAT DECIDES MOST ROWS: a PRE-WARMED read is not a sub-second read, it is a read
 * that is USUALLY fast. The pre-warmer runs on a 150s interval against a 300s TTL band, and on
 * 2026-10-27 its own log showed it losing that race — `cycle 334s (sweep 184.1s + interval
 * 150s) >= the 300s TTL floor`, logged at ERROR, "cold for 34s of every cycle" — with two
 * further sweeps logged `thin` at 97% and 82%. I then observed the cold path directly:
 * `govern/audit/posture` returned 11.914s on the first of five consecutive host curls. So
 * every pre-warmed surface is excluded, and the method is recorded per row.
 *
 * Do NOT change the interval or any TTL to make a row qualify. Lowering the interval was
 * rejected deliberately: it adds ~50% more concurrent pressure on Bedrock, CloudWatch and Cost
 * Explorer, and a real ThrottlingException has been observed on this account.
 *
 * THE SUBSTRATE CHANGED MID-MEASUREMENT, AND EVERY ROW SAYS WHICH SIDE IT IS FROM
 * -------------------------------------------------------------------------------
 * The backend container was recreated on 2026-10-27 at ~15:5x with `_TTL_FLEET` raised from
 * 60s to 600s — a TTL that had been SHORTER than its own 66.6s fill time, so
 * `operations/fleet/status` was permanently cold and was the dominant threadpool cost on every
 * Govern page. Verified live in the container (`_TTL_FLEET = 600`), not inferred from the
 * commit. Platform-wide contention dropped as a result, and several of these endpoints
 * re-measured FASTER afterwards. Every row therefore carries both readings and says which
 * process it came from. Two consequences a future author needs:
 *
 *   1. `metrics` is the row whose figure the change invalidated — 4.180s became 0.158s. It is
 *      kept excluded on the STRUCTURAL ground (a 30s TTL cannot be held hot by a 150s sweep, so
 *      it is cold on most arrivals by design, and the surface makes two reads whose costs add),
 *      explicitly NOT on the superseded number. If someone measures its post-change COLD fill
 *      and it is comfortably sub-second, that is a legitimate reason to re-rule it. Nobody has.
 *   2. The pre-warm exclusion rule did NOT weaken. Sweep 1 on the new process still logged
 *      `cycle 370s ... >= the 300s TTL floor` at ERROR ("cold for 70s of every cycle"), with
 *      later sweeps at `thin` 94% and 93%. Three warm samples that miss a 70s-per-370s cold
 *      window are not evidence that the window closed.
 *
 * `traces` and `policy` were re-measured after the recreate and are still multi-second on BOTH
 * reads (3.286s / 2.756s and 2.327s / 1.800s), so those two exclusions do not depend on any of
 * this.
 *
 * Every figure carries its METHOD, because several are actively misleading without one.
 */
export interface ExecutiveRuling {
  view: AuditView;
  /** Admitted to the leadership workspace? */
  admitted: boolean;
  /**
   * The endpoint whose cost this ruling is about, or `null` when the surface reads NOTHING.
   *
   * `null`, never `''`. The distinction is the whole reason this field exists: "admitted
   * because its read is fast" and "admitted because it has no read" are different facts, and
   * collapsing them inflates the headline count. An empty string would make a zero-fetch view
   * indistinguishable from one whose endpoint nobody recorded.
   */
  reads: string | null;
  /** The measured figure, with its unit. Never a bare adjective. */
  measured: string;
  /** How the figure was obtained, and why it means what the verdict says. */
  method: string;
}

export const EXECUTIVE_RULINGS: readonly ExecutiveRuling[] = [
  {
    view: 'trail',
    admitted: true,
    reads: 'govern/audit/events/feed',
    measured: '27ms – 516ms over 17 reads',
    method:
      'Host curls of govern/audit/events/feed on 2026-10-27, in two batches of 7 and 10. The endpoint is ABSENT from the backend pre-warm plan, so every one of those is a true cold read and there is no warm entry to be fooled by — the only audit surface where that is true. It is a DynamoDB query with no AWS fan-out, issued as a single call in auditLog.ts loadRemote(), not a Promise.all over siblings. Confirmed after the backend was recreated at 15:5x: 0.332s / 0.024s / 0.052s, consistent with the 17 earlier samples.',
  },
  {
    view: 'readiness',
    admitted: true,
    reads: null,
    measured: 'no read at all',
    method:
      'Source inspection, not timing: this view holds no useEffect, no Api call and no fetch, and renders only this constant. A zero-fetch view cannot saturate the threadpool, which is why the ledger belongs inside the workspace rather than being a note about one that was never built.',
  },
  {
    view: 'posture',
    admitted: false,
    reads: 'govern/audit/posture',
    measured: '11.914s cold, then 0.025s – 0.065s',
    method:
      'Five consecutive host curls of govern/audit/posture on 2026-10-27. The first observed the cold path and matches the 12.9s / 0.1s pair recorded at cache_prewarm.py:267. The warm 25-50ms reading an external curl usually sees is an ARTEFACT of in-container pre-warming, and the pre-warmer is not winning its TTL race: one sweep logged ERROR at cycle 334s against a 300s floor, and sweep 176 named this very endpoint its slowest member at 62.5s. RE-MEASURED after the backend was recreated at 15:5x with _TTL_FLEET raised 60s to 600s: 0.044s / 0.036s / 0.037s, all warm. The cold TAIL is what disqualifies it and the tail survived the recreate - sweep 1 on the new process logged LOSING at cycle 370s ("cold for 70s of every cycle") and sweeps 3 and 5 logged thin at 94% and 93%. Three samples that miss a 70s-per-370s cold window do not make a read unconditional.',
  },
  {
    view: 'conformance',
    admitted: false,
    reads: 'govern/audit/conformance',
    measured: '4.395s worst of 5 reads',
    method:
      'Five host curls of govern/audit/conformance on 2026-10-27: 0.061s / 0.072s / 0.230s / 0.110s / 4.395s. Verified in the backend rather than inferred — get_conformance() calls _measure(), which is get_or_load on the SAME audit:posture:measure entry /posture populates, so it is exactly as warm as posture is and inherits posture’s cold path. Re-measured after the backend recreate: 0.085s / 0.067s / 0.048s, warm - and still inheriting posture’s tail, for the same reason.',
  },
  {
    view: 'candidates',
    admitted: false,
    reads: 'govern/trail/ai-activity',
    measured: '4.405s worst of 3 cold reads',
    method:
      'Three host curls of govern/trail/ai-activity spaced 65s apart on 2026-10-27 — past the 60s TTL and absent from the pre-warm plan, so each is genuinely cold: 0.066s / 4.405s / 0.765s. The 463ms figure previously on record was a cold read, but not the worst one. Re-measured after the backend recreate: 0.608s / 0.029s / 0.031s - faster, but 0.608s is still 61% of the whole ceiling on one sample, against a 4.405s worst case I measured myself, and a 60s TTL cannot be held hot by a 150s sweep either.',
  },
  {
    view: 'ai-activity',
    admitted: false,
    reads: 'govern/trail/ai-activity',
    measured: '4.405s worst of 3 cold reads',
    method:
      'The same cache key as Candidate Incidents (trail:ai:{region}:{hours}:{per_source} in govern_trail_service.py), so the same measurement governs it. Opening both costs one AWS read inside the 60s TTL, which makes it cheap as a SECOND click and does not make the first click sub-second. Same re-measurement applies: 0.608s on the first read after the backend recreate.',
  },
  {
    view: 'sessions',
    admitted: false,
    reads: 'govern/agentcore/sessions',
    measured: '11.117s cold, then 0.026s',
    method:
      'Consecutive host curls at days=7, limit=500 on 2026-10-30, against the container rebuilt with this endpoint in it. Excluded on the cold figure, which is the whole ceiling eleven times over. The read issues no AWS call of its own — it groups the SAME `agentcore:traces:{region}:{days}:{limit}` entry the Agent Trace Explorer fills — so the 11.1s IS the span query, and that is also why it cannot be configured cheap: there is no lighter query to ask. Verified in the same run that the pair really do share one entry: `traces` at the identical days+limit returned 0.023s immediately after this endpoint filled it. That makes this surface free as a SECOND click behind the trace explorer and 11s as a first one, which is the same pattern as Candidate Incidents and AI Activity, and it is the first click a workspace contract has to survive. Neither endpoint is in the pre-warm plan, so there is no warm entry to be fooled by.',
  },
  {
    view: 'metrics',
    admitted: false,
    reads: 'govern/operations/incidents',
    measured: '4.180s cold, then 0.036s',
    method:
      'Consecutive host curls of govern/operations/incidents on 2026-10-27, against 24.0s / 28.5s at cache_prewarm.py:219. It sits on the pre-warmer’s SLOW tier behind a 30s TTL, so it is cold most of the time by design — the 150s interval cannot hold a 30s entry, which is a property of the interval and not a race the sweep can lose. AuditMetricsPanel calls useIncidents() unconditionally, so this cannot be configured cheap. THIS FIGURE IS SUPERSEDED and the row is kept excluded on the STRUCTURAL ground, not on it: after the backend was recreated with _TTL_FLEET raised 60s to 600s, the same endpoint answered 0.158s / 0.034s / 0.034s, so 4.180s was platform contention rather than this endpoint’s own cost. What has not changed is that a 30s TTL cannot be held hot by a 150s sweep, so this read is cold on most arrivals by design, and this surface makes TWO reads (feed + incidents) whose costs add. Its post-change cold fill has not been measured by me at all.',
  },
  {
    view: 'traces',
    admitted: false,
    reads: 'govern/agentcore/traces',
    measured: '7.797s then 5.803s',
    method:
      'Consecutive host curls of govern/agentcore/traces?days=7 on 2026-10-27. Multi-second on BOTH reads, so this is not a caching artefact — it is a CloudWatch Logs Insights query over the AgentCore span groups, absent from the pre-warm plan, and every arrival pays it. The only surface here that would fail the contract even with a perfect cache. CONFIRMED after the backend recreate: 3.286s then 2.756s, still multi-second on both reads.',
  },
  {
    view: 'policy',
    admitted: false,
    reads: 'policies/observability/events',
    measured: '11.450s, then 2.721s / 1.860s',
    method:
      'Host curls on 2026-10-27. The route is /api/v1/policies/observability/events — NOT a /govern/ route, so the Govern pre-warm plan could never cover it, and it does not reach sub-second on a re-hit: it is uncached. 3.3s under a concurrent sweep. CONFIRMED after the backend recreate: 2.327s then 1.800s, still multi-second on both reads.',
  },
  {
    view: 'evidence',
    admitted: false,
    reads: 'govern/data-sources/status',
    measured: '56.8s and 93.9s in the pre-warmer’s own log',
    method:
      'The pre-warmer named govern/data-sources/status its SLOWEST member on two separate sweeps on 2026-10-27, at 56.8s and 93.9s; cache_prewarm.py:194 records 40.1s / 27.3s. Host curls returned 0.995s then 0.114s off the warm entry, which is the artefact rather than the cost. It is one real AWS call per source across ~50 probes.',
  },
  {
    view: 'ct-lake',
    admitted: false,
    reads: 'govern/ctlake/ai-activity',
    measured: '2.5s under sweep — and it is BILLED',
    method:
      'Excluded on COST as well as latency, and deliberately NOT re-measured on 2026-10-27: it is a CloudTrail Lake query behind a 1h TTL, so a cache-busting read to get a sharper number would have run a second billed query. 2.5s under a concurrent sweep is the figure on record. A surface that charges money per cold arrival is the wrong thing to put behind a leadership page that is reloaded all day.',
  },
];

/**
 * Split the ledger. Extracted as a pure function because every one of these counts reaches the
 * screen, and this repo has paid three times for an inline ternary nothing could assert on.
 *
 * THREE BUCKETS, NOT TWO, and the third is the one that matters:
 *
 *   `admittedReads`  admitted AND has a read — the surfaces whose COST clears the bar
 *   `admittedNoRead` admitted BECAUSE it has no read at all (`reads === null`)
 *   `excluded`       ruled out
 *
 * and `admittedReads + admittedNoRead + excluded === total`.
 *
 * Splitting the admitted half is not pedantry. The first version of the chooser card said "2
 * are admitted", which a reader would fairly take as "two audit surfaces are fast enough" —
 * and only ONE is. The other is this ledger, which is admitted because it fetches nothing.
 * Reporting one number there would have inflated the honest answer by 100%. `reads === null`
 * is the explicit test; `!r.reads` would also swallow an empty string, which is the same class
 * of bug as `?? 0`.
 *
 * The gate pairs `admitted` against `auditViewsOf('executive')` in both directions, so a
 * surface cannot be promoted onto the leadership workspace without a ruling that admits it,
 * and cannot be admitted here without being mounted.
 */
export function executiveAdmissions(
  rulings: readonly ExecutiveRuling[] = EXECUTIVE_RULINGS,
): {
  admitted: readonly ExecutiveRuling[];
  admittedReads: readonly ExecutiveRuling[];
  admittedNoRead: readonly ExecutiveRuling[];
  excluded: readonly ExecutiveRuling[];
  total: number;
} {
  const admitted = rulings.filter((r) => r.admitted);
  return {
    admitted,
    admittedReads: admitted.filter((r) => r.reads !== null),
    admittedNoRead: admitted.filter((r) => r.reads === null),
    excluded: rulings.filter((r) => !r.admitted),
    total: rulings.length,
  };
}

const BY_ID = new Map<string, AuditTabConfig>(TABS.map((t) => [t.id, t]));

/**
 * Kept as an export because it is the `?tab=` allowlist and a test reads it. Derived from
 * `TABS` rather than written out again, so the switcher and the allowlist cannot drift —
 * which is the drift that let `?tab=reports` become a live link to nowhere.
 */
export const AUDIT_VIEWS = TABS.map((t) => t.id) as readonly AuditView[];

/** Resolve a raw `?tab=` value to a view. Returns null when the value names no view. */
export function resolveAuditView(raw: string | null): AuditView | null {
  return raw !== null && BY_ID.has(raw) ? (raw as AuditView) : null;
}

/** Is `view` one of the known surfaces? Narrow, so callers can trust the cast. */
export function isAuditView(value: string | null | undefined): value is AuditView {
  return value !== null && value !== undefined && BY_ID.has(value);
}

interface AuditViewGroup {
  /** `null` renders the row without a group label — used where the target is flat. */
  label: string | null;
  views: AuditView[];
}

interface AuditWorkspaceConfig {
  id: AuditWorkspaceId;
  label: string;
  /** Who this page is for, in the first person. Shown on the chooser. */
  persona: string;
  /** One line under the title. */
  blurb: string;
  icon: IconName;
  groups: AuditViewGroup[];
  /**
   * Active-tab classes, written out in full. Tailwind scans source text, so a constructed
   * `border-${accent}-600` would never be emitted. They are config rather than a conditional
   * in the renderer so the accent is a stated property a verification harness can read off
   * this array instead of assuming one.
   *
   * The AI Ops vocabulary is reused on purpose — operator indigo, assurance emerald,
   * executive blue. A reader who has learned that the emerald tab row means "you are in the
   * evidence workspace" should not have to relearn it per module, and blue means leadership in
   * both. AI Ops' builder SKY accent is deliberately unclaimed here rather than reassigned,
   * because audit has no builder persona and sky should still mean the workspace it means in
   * AI Ops.
   */
  activeClass: string;
  /** Chooser card accent, also written out in full for the same reason. */
  cardIconClass: string;
  /** First view on arrival — the cheapest MEASURED read available to that persona. */
  defaultView: AuditView;
}

export const AUDIT_WORKSPACES: AuditWorkspaceConfig[] = [
  {
    id: 'operator',
    label: 'Operator',
    persona: 'I work the trail.',
    blurb:
      'What happened, and what still needs a human to look at it.',
    icon: 'wrench-screwdriver',
    groups: [
      // `trail` is first AND cheapest (27-34ms), so this workspace cannot land on a
      // multi-second read. The two CloudTrail views share one cache key, so opening both
      // costs one AWS read inside the 60s TTL.
      { label: 'Record', views: ['trail'] },
      { label: 'Review', views: ['candidates', 'ai-activity'] },
      // `metrics` lives here rather than on the leadership workspace because its
      // `operations/incidents` read measured 4.180s cold / 0.036s warm on 2026-10-27, against
      // 24.0s at cache_prewarm.py:219 on the slow tier. This workspace carries no sub-second
      // contract — the AI Ops operator workspace deliberately holds 24-70s reads for the same
      // reason — so a slow read is admissible here in a way it is not on an executive page.
      { label: 'Measure', views: ['metrics'] },
    ],
    activeClass: 'border-indigo-600 text-indigo-600',
    cardIconClass: 'bg-indigo-50 border-indigo-100 text-indigo-600',
    // The cheapest read in the module and the first step of the work, so this workspace
    // cannot land on a multi-second fetch.
    defaultView: 'trail',
  },
  {
    id: 'assurance',
    label: 'Assurance',
    persona: 'I have to evidence it.',
    blurb:
      'Control-by-control evidence, the conformance record behind it, and what is measurably not measured.',
    icon: 'shield-check',
    // Grouped by the reading order of the evidence argument: the controls exist (posture),
    // here is the maturity record scored from them (conformance), here is the span-level
    // trail (sessions, traces) and the enforcement decisions (policy) — then the widest
    // frame, which is what AVA can and cannot read at all (evidence, ct-lake).
    //
    // `sessions` sits BEFORE `traces` in the Trail group on purpose: a session is the
    // coarser rung, so the reading order is interaction -> call hierarchy rather than the
    // reverse. The two also share one cache entry, so opening sessions first makes the
    // trace explorer free rather than the other way round costing twice.
    groups: [
      { label: 'Controls', views: ['posture', 'conformance'] },
      { label: 'Trail', views: ['sessions', 'traces', 'policy'] },
      { label: 'Coverage', views: ['evidence', 'ct-lake'] },
    ],
    activeClass: 'border-emerald-600 text-emerald-600',
    cardIconClass: 'bg-emerald-50 border-emerald-100 text-emerald-600',
    // There is no cheap landing to pick here: every view in this workspace is multi-second
    // cold. `posture` is the default because it is the first step of the evidence argument
    // and, at 12.9s, is still among the cheapest cold reads in the workspace (traces is
    // 3.4-16.1s, evidence is 40.1s in the pre-warm record).
    defaultView: 'posture',
  },
  {
    id: 'executive',
    label: 'Executive',
    persona: 'I need the state of it.',
    blurb:
      'Sub-second reads only. One surface clears that bar; the second tab is the ledger of what does not, and why.',
    icon: 'chart-bar-square',
    // TWO views, and the shape is the honest consequence of the measurement rather than a
    // target that was aimed for. `trail` is the ONLY audit surface whose read is sub-second
    // UNCONDITIONALLY — it is absent from the pre-warm plan, so its 27-516ms over 17 reads is
    // the real cost and not a warm entry. Every other surface is either multi-second cold
    // (traces fails on BOTH reads, so it is not a caching artefact), pre-warmed and therefore
    // only USUALLY fast on a sweep the backend's own log says is losing its TTL race, or
    // billed per query. `EXECUTIVE_RULINGS` carries the figure and the method for each.
    //
    // `readiness` is NOT padding, and that distinction is worth being explicit about, because
    // padding this workspace is the one thing that would make it worse than not existing. It
    // issues ZERO reads, so it cannot consume the latency budget it describes; and its content
    // is the material that used to be a "this workspace was not built" card on the chooser. A
    // leadership reader asking "what is the state of it" is entitled to "and here is what this
    // view cannot tell you, with the measurement". Moving that from a notice ABOUT an absent
    // workspace into a tab OF the built one is the whole change.
    //
    // Flat on purpose: a group label over two tabs costs sticky-header height for nothing.
    groups: [{ label: null, views: ['trail', 'readiness'] }],
    // Executive BLUE, the same accent AI Ops gives the same persona, written out in full
    // because Tailwind scans source text and a constructed class is never emitted.
    activeClass: 'border-blue-600 text-blue-600',
    cardIconClass: 'bg-blue-50 border-blue-100 text-blue-600',
    // The cheapest read in the workspace, which is the rule every workspace here obeys — and
    // the cheapest in the module. `readiness` costs nothing at all, but landing a leadership
    // reader on a ledger of exclusions rather than on the record would be an odd first screen
    // for "I need the state of it".
    defaultView: 'trail',
  },
];

const WORKSPACE_BY_ID = new Map<AuditWorkspaceId, AuditWorkspaceConfig>(
  AUDIT_WORKSPACES.map((w) => [w.id, w])
);

/** Flat list of the views a workspace mounts, in render order. */
export function auditViewsOf(workspace: AuditWorkspaceId): AuditView[] {
  return (WORKSPACE_BY_ID.get(workspace)?.groups ?? []).flatMap((g) => g.views);
}

/**
 * The canonical URL for a view.
 *
 * Every deep link into this module should go through here. That is the point: moving a view
 * between workspaces then cannot silently strand a link, because there is no second place
 * where the view -> path mapping is written down.
 */
export function auditHubHref(view: AuditView): string {
  const t = BY_ID.get(view);
  // `t` is non-null for every `AuditView` by construction; the fallback keeps this total
  // rather than throwing inside a render path.
  return t === undefined
    ? '/govern/audit'
    : `/govern/audit/${t.workspace}?tab=${t.id}`;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// THE ONE FEED VERDICT
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * AuditFeedBadge — the ONLY implementation of the audit-feed verdict in this file.
 *
 * Every surface that renders the audit event feed renders THIS, so the feed cannot acquire a
 * second verdict by being shown in a second workspace. That is not a tidiness preference: the
 * defect this replaces was one feed carrying two verdicts 2,779px apart on one page (see the
 * file docblock), and splitting the page across separate URLs would have turned that into one
 * verdict per persona — the same defect, spread wider and harder to spot.
 *
 * The arm selector is `auditBadgeState` from ./auditLog, the single tested implementation of
 * `live && seeded === 0`. It is NOT re-derived here. `live={...}` is passed explicitly
 * because `LiveDataBadge` keeps its green pill on an omitted `live`.
 *
 * Three arms, not two. The third is the one that keeps being missed: the audit table can
 * ANSWER and still hand back demo-seeded rows, and measured-AND-seeded is not Live.
 */
function AuditFeedBadge({ detail }: { detail?: string }) {
  const provenance = useAuditProvenance();
  const badgeState = auditBadgeState(provenance);

  if (badgeState === 'live') {
    return (
      <LiveDataBadge
        live
        source="Audit API"
        detail={
          (detail ?? `${provenance!.measured} recorded events read from the audit table`)
          + (provenance!.truncated ? ' (page capped, so the total is a floor)' : '')
        }
      />
    );
  }
  if (badgeState === 'seeded') {
    return (
      <MockDataBadge
        integration={`Audit table read, but ${provenance!.seeded} of ${provenance!.total} events are demo seed data (graduation backfill)`}
      />
    );
  }
  return (
    <MockDataBadge
      integration={provenance?.note
        ?? 'Audit log not read — event log & incidents illustrative. Live CloudTrail AI-activity is measured separately under Review.'}
    />
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// VIEW BODIES
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * TrailView — charts, filters, the event timeline, the detail drawer and the trace modal.
 *
 * This is the body that used to sit under `view === 'trail'`. It is unchanged in substance.
 * The one correctness change is the Event Trend card's badge, which keyed off bare `isLive`
 * and therefore rendered Live over a feed carrying 4 seeded rows while the page header
 * rendered Demo. It now renders `AuditFeedBadge`, the same component as the view header, so
 * the two statements are the same statement.
 */
function TrailView() {
  const [catFilter, setCatFilter] = useState<CatFilter>('all');
  const [sevFilter, setSevFilter] = useState<SevFilter>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<AuditEvent | null>(null);
  const [showTraceViewer, setShowTraceViewer] = useState(false);

  // Shared append-only log: static seed + decisions appended live (e.g. from the
  // Handoff Workspace). Updates here when a handoff is resolved.
  const events = useAuditEvents();
  const isLive = useIsAuditLive();
  // Ids of rows that are on screen but NOT confirmed stored in the audit log. See the
  // comment on `unpersistedIds` in ./auditLog — these are optimistically-appended events
  // whose POST failed or is still in flight, and they sit in the same list as backend rows.
  const unpersistedIds = useUnpersistedAuditIds();

  // "Today" = the most recent calendar day present in the event stream, derived
  // from the data rather than hardcoded so the KPI stays correct as events change.
  const { latestDay, eventsToday } = useMemo(() => {
    const days = events.map(e => e.ts.slice(0, 10)).sort();
    const day = days[days.length - 1] ?? '';
    return { latestDay: day, eventsToday: events.filter(e => e.ts.startsWith(day)).length };
  }, [events]);

  const handleOpenTrace = useCallback(() => {
    setShowTraceViewer(true);
  }, []);

  const handleExportEvidence = useCallback(() => {
    if (selected) {
      // Pass the measured live flag AND this row's own persisted state. The feed's liveness
      // is not a statement about an individual row — lending it to one is how a
      // browser-only event acquires a server provenance.
      exportEvidenceBundle(
        selected,
        isLive,
        !isUnpersistedAuditEvent(selected.id, unpersistedIds),
      );
    }
  }, [selected, isLive, unpersistedIds]);

  const filtered = useMemo(() => events.filter(e => {
    const catOk = catFilter === 'all' || e.category === catFilter;
    const sevOk = sevFilter === 'all' || e.severity === sevFilter;
    const q = search.toLowerCase();
    const searchOk = !q
      || e.summary.toLowerCase().includes(q)
      || (e.agent?.toLowerCase().includes(q) ?? false)
      || e.actor.toLowerCase().includes(q)
      || e.id.toLowerCase().includes(q);
    return catOk && sevOk && searchOk;
  }), [events, catFilter, sevFilter, search]);

  const countByCategory = useMemo(() => {
    const acc: Record<string, number> = {};
    events.forEach(e => { acc[e.category] = (acc[e.category] ?? 0) + 1; });
    return acc;
  }, [events]);

  // MEASURED from the event feed this page already holds. See `bucketEventsByDay` above
  // for the window, the measured-zero rule and why the counts are a floor.
  const { dailyTrend, daysWithEvents } = useMemo(
    () => bucketEventsByDay(events, latestDay),
    [events, latestDay],
  );

  const categories: { id: keyof typeof catBg; label: string }[] = [
    { id: 'guardrail',   label: 'Guardrail' },
    { id: 'incident',    label: 'Incident' },
    { id: 'approval',    label: 'Approval' },
    { id: 'deployment',  label: 'Deployment' },
    { id: 'config',      label: 'Config' },
    { id: 'enforcement', label: 'Enforcement' },
    { id: 'a2a',         label: 'A2A' },
    { id: 'control_action', label: 'Fleet Control' },
  ];

  const severities: SevFilter[] = ['all', 'critical', 'high', 'medium', 'low'];

  return (
    <div>
      {/* THE VIEW-LEVEL FEED VERDICT.
       *
       * The page header used to carry this, 2,640px above the view switcher. It is here now,
       * at the top of the view that actually reads the feed, and it is the same component the
       * Event Trend card renders below. */}
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        <span className="text-xs font-medium text-slate-500">Event feed</span>
        <AuditFeedBadge />
      </div>

      {/* Trail-specific KPIs (event volume + evidence bundles — not scorecard metrics) */}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-3 mb-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Events Today</div>
          <div className="text-2xl font-semibold text-slate-900 mt-1">{eventsToday}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">{latestDay || 'All categories'}</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Total Events</div>
          <div className="text-2xl font-semibold text-slate-900 mt-1">{events.length}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">In the log</div>
        </div>
        {/* Nothing records exports — they are browser downloads — so this tile
            shows an em dash rather than the "12" it used to assert, and says
            what an export is now that the fabricated attestation is gone. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Evidence Exports</div>
          <div className="text-2xl font-semibold text-slate-400 mt-1">—</div>
          <div className="text-[11px] text-slate-400 mt-0.5">Not tracked · client-side, unattested</div>
        </div>
      </div>

      {/* Row 2: charts */}
      <div className="grid grid-cols-1 lg:grid-cols-[2fr_1fr] gap-4 mb-4">
        {/* CARD-LEVEL BADGE, which this card did not have. It previously plotted a sine
            formula with no badge of its own, so it inherited the page header's Live state —
            a fabricated series under a measured claim. It was then given a badge keyed off
            bare `isLive`, which was the SAME defect one step removed: on the live feed
            (live:true, seeded:4) that rendered Live while the page header rendered Demo. It
            now renders `AuditFeedBadge`, so this card and the view header are one statement
            and cannot disagree. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-1 gap-2">
            <div className="text-sm font-semibold text-slate-900">Event Trend — 30 days to {latestDay || 'n/a'}</div>
            <div className="flex items-center gap-3 text-[11px]">
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-sky-500" /> Events</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-rose-500" /> Critical or high</span>
            </div>
          </div>
          <div className="mb-3">
            <AuditFeedBadge
              detail={`${events.length} events bucketed by calendar day from the audit feed. Per-day counts are a floor — the API caps the list, so the earliest days in the window can be undercounted.`}
            />
          </div>
          {dailyTrend.length === 0 ? (
            <div className="h-[180px] flex items-center justify-center text-center">
              <div className="text-[11px] text-slate-500 max-w-xs">
                No dated events in the feed, so no trend is derivable. This renders empty rather than
                anchoring a 30-day window on today and publishing thirty zeros.
              </div>
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={180}>
              <AreaChart data={dailyTrend}>
                <defs>
                  <linearGradient id="eventsGrad2" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#0ea5e9" stopOpacity={0.3} />
                    <stop offset="100%" stopColor="#0ea5e9" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="day" tick={{ fill: '#94a3b8', fontSize: 10 }} interval={4} />
                <YAxis tick={{ fill: '#94a3b8', fontSize: 10 }} allowDecimals={false} />
                <Tooltip contentStyle={tooltipStyle} />
                <Area type="monotone" dataKey="events" name="Events" stroke="#0ea5e9" fill="url(#eventsGrad2)" strokeWidth={2} />
                <Area type="monotone" dataKey="severe" name="Critical or high" stroke="#ef4444" fill="none" strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
          )}
          {dailyTrend.length > 0 && (
            <div className="text-[10px] text-slate-400 mt-2 leading-relaxed">
              {daysWithEvents} of the 30 days in this window carry an event. A day at zero was read and
              holds nothing — it is a measured zero, not a gap. Counts are a floor: the audit API caps
              the list it returns, so the earliest days can be undercounted. &quot;Guardrail hits&quot;
              and &quot;violations&quot; are not fields an audit event carries and are no longer plotted.
            </div>
          )}
        </div>

        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="text-sm font-semibold text-slate-900 mb-3">Events by Category</div>
          <ResponsiveContainer width="100%" height={180}>
            <BarChart
              data={categories.map(c => ({ category: c.label, count: countByCategory[c.id] ?? 0 }))}
              layout="vertical"
              margin={{ left: 10 }}
            >
              <CartesianGrid horizontal={false} strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis type="number" tick={{ fill: '#94a3b8', fontSize: 10 }} />
              <YAxis type="category" dataKey="category" tick={{ fill: '#475569', fontSize: 10 }} width={80} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="count" fill="#6366f1" radius={[0, 6, 6, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 mb-4" role="group" aria-label="Event filters">
        <input
          type="text"
          placeholder="Search events, agents, or trace IDs..."
          value={search}
          onChange={e => setSearch(e.target.value)}
          aria-label="Search audit events"
          className="flex-1 min-w-[240px] py-2 px-3 bg-white border border-slate-200 rounded-lg text-sm outline-none focus:border-slate-400"
        />
        <div className="flex gap-1 flex-wrap" role="group" aria-label="Filter by category">
          <button
            onClick={() => setCatFilter('all')}
            aria-pressed={catFilter === 'all'}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${catFilter === 'all' ? 'bg-slate-900 text-white' : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'}`}
          >
            All ({events.length})
          </button>
          {categories.map(c => (
            <button
              key={c.id}
              onClick={() => setCatFilter(catFilter === c.id ? 'all' : c.id)}
              aria-pressed={catFilter === c.id}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                catFilter === c.id
                  ? `${catBg[c.id]} border`
                  : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'
              }`}
            >
              {c.label} ({countByCategory[c.id] ?? 0})
            </button>
          ))}
        </div>
        <div className="flex gap-1" role="group" aria-label="Filter by severity">
          {severities.map(s => (
            <button
              key={s}
              onClick={() => setSevFilter(s)}
              aria-pressed={sevFilter === s}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                sevFilter === s
                  ? 'bg-slate-900 text-white'
                  : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'
              }`}
            >
              {s === 'all' ? 'All sev' : s}
            </button>
          ))}
        </div>
      </div>

      {/* Timeline */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="divide-y divide-slate-100">
          {filtered.map(e => {
          // A row that the audit log has not confirmed storing. It is in this list because
          // dropping an operator's just-recorded decision would lose it silently, but it
          // must not look like the recorded rows around it.
          const unpersisted = isUnpersistedAuditEvent(e.id, unpersistedIds);
          return (
            <button
              key={e.id}
              onClick={() => setSelected(e)}
              className={`w-full text-left px-5 py-3 hover:bg-slate-50/60 transition flex items-center gap-3${
                unpersisted ? ' bg-amber-50/40 border-l-2 border-l-amber-400' : ''
              }`}
            >
              <span className="text-[11px] font-mono text-slate-400 w-32 flex-shrink-0">{e.ts}</span>
              {unpersisted && (
                <span
                  className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 uppercase flex-shrink-0"
                  title="Recorded in this browser only. The control-plane audit log has not confirmed storing it — the POST failed or is still in flight. Not a recorded audit event."
                >
                  Not persisted
                </span>
              )}
              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${catBg[e.category]} uppercase`}>
                {e.category}
              </span>
              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded uppercase ${sevBg[e.severity]}`}>
                {e.severity}
              </span>
              <span className="text-sm text-slate-900 flex-1 truncate">{e.summary}</span>
              {e.agent && <span className="text-[11px] text-slate-400 hidden md:inline">{e.agent}</span>}
              <Icon name="arrow-top-right-on-square" className="w-4 h-4 text-slate-300" />
            </button>
          );
          })}
        </div>
        {filtered.length === 0 && (
          <EmptyState
            icon="search"
            title="No events match your filter"
            description="Try adjusting your filters or search criteria. Events appear when guardrails trigger, policies evaluate, or incidents occur."
            tips={[
              'Clear category or severity filters to see more events',
              'Check the search query for typos',
              'Events stream from CloudTrail and EventBridge when live',
            ]}
          />
        )}
      </div>

      {/* Event detail drawer */}
      <Drawer
        open={selected != null}
        onClose={() => setSelected(null)}
        title={selected ? `Event ${selected.id}` : ''}
        subtitle={selected?.ts}
        width="md"
      >
        {selected && (
          <div className="space-y-5">
            <div className="flex flex-wrap gap-2">
              <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border uppercase ${catBg[selected.category]}`}>{selected.category}</span>
              <span className={`text-[10px] font-semibold px-2 py-0.5 rounded uppercase ${sevBg[selected.severity]}`}>{selected.severity}</span>
            </div>

            {/* The drawer is where Export Evidence is clicked, so the warning has to be
                here and not only on the row behind it. */}
            {isUnpersistedAuditEvent(selected.id, unpersistedIds) && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 p-3">
                <div className="flex items-start gap-2">
                  <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <div className="text-xs font-semibold text-amber-900">Not persisted to the audit log</div>
                    <p className="text-[11px] text-amber-800 mt-0.5 leading-snug">
                      This event was recorded in this browser and the control plane has not confirmed storing
                      it — the write either failed or has not returned. It exists in one browser session, so it
                      is not a recorded audit event and nothing on the server will corroborate it. An export
                      will say so.
                    </p>
                  </div>
                </div>
              </div>
            )}

            <div>
              <div className="text-[10px] uppercase tracking-widest text-slate-400">Summary</div>
              <div className="text-sm text-slate-900 mt-1">{selected.summary}</div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="text-[10px] uppercase tracking-widest text-slate-400">Actor</div>
                <div className="text-sm text-slate-900 mt-1"><MaskedIdentity identity={selected.actor} /></div>
              </div>
              {selected.agent && (
                <div>
                  <div className="text-[10px] uppercase tracking-widest text-slate-400">Agent</div>
                  <div className="text-sm text-slate-900 mt-1">{selected.agent}</div>
                </div>
              )}
            </div>

            <div>
              <div className="text-[10px] uppercase tracking-widest text-slate-400">Action Taken <span className="normal-case tracking-normal text-slate-300">· what happened (API-level)</span></div>
              <div className="text-sm text-slate-900 mt-1">{selected.action}</div>
            </div>

            {selected.decisionContext && (
              <div className="bg-indigo-50/60 rounded-lg p-3 border border-indigo-100">
                <div className="text-[10px] uppercase tracking-widest text-indigo-500">Decision Context <span className="normal-case tracking-normal text-indigo-300">· why it happened</span></div>
                <div className="text-sm text-slate-700 mt-1">{selected.decisionContext}</div>
                <div className="text-[10px] text-slate-400 mt-2">Reasoning capture (Bedrock invocation logging + tracing) — distinct from API-level logs. Required for autonomous-agent accountability per the AWS agentic-governance framework.</div>
              </div>
            )}

            {selected.evidence && (
              <div>
                <div className="text-[10px] uppercase tracking-widest text-slate-400">Evidence</div>
                <div className="text-sm text-slate-900 mt-1 font-mono">{selected.evidence}</div>
                <div className="text-[11px] text-slate-500 mt-2">
                  Free-text reference recorded with the event (trace handle, ticket, or run id). Export produces an
                  unattested JSON copy of this record — not a signed or integrity-verified bundle.
                </div>
              </div>
            )}

            <div className="pt-3 border-t border-slate-100 flex gap-2">
              <button
                onClick={handleOpenTrace}
                className="flex-1 px-3 py-2 rounded-lg bg-slate-900 text-white text-sm font-medium hover:bg-slate-800 transition"
              >
                Open Trace
              </button>
              <button
                onClick={handleExportEvidence}
                className="flex-1 px-3 py-2 rounded-lg bg-white text-slate-700 border border-slate-200 text-sm font-medium hover:bg-slate-50 transition"
              >
                Export Evidence
              </button>
            </div>
          </div>
        )}
      </Drawer>

      {/* Trace Viewer Modal */}
      {showTraceViewer && selected && (
        <TraceViewerModal event={selected} onClose={() => setShowTraceViewer(false)} />
      )}
    </div>
  );
}

/**
 * EvidenceView — measured source reachability, and an explicit statement of what is NOT
 * measured. Moved verbatim from the former `view === 'evidence'` block.
 *
 * ITS HONESTY IS THE POINT AND IS LOAD-BEARING IN FOUR PLACES, none of which may be
 * "tidied" into a verdict:
 *   1. the self-declaring "Evidence coverage is not measured" card, with three em-dash tiles
 *      each naming its own missing prerequisite;
 *   2. the `MockDataBadge` on the expected-evidence taxonomy, which is a reference list and
 *      not a collection status;
 *   3. the neutral bullets in that taxonomy — a check or warning glyph beside "Guardrail
 *      configs" would re-assert the collection status this section cannot measure;
 *   4. two sections carry NO badge at all, deliberately. There is no correct badge for
 *      "structurally unmeasurable", and inventing one would be worse than the absence.
 */
function EvidenceView() {
  return (
    <div className="space-y-6">
      {/* Evidence coverage — honestly not measured.
          This row used to carry four hardcoded KPIs: "Overall Coverage 78%"
          with a 78%-wide progress bar, "Evidence Items 142" (+12 this week),
          "Gaps Identified 7" with a dead #gaps anchor, and a "Last Refresh:
          Live" tile whose pulsing emerald dot read "Connected to AWS".
          Nothing measured any of them, and the last asserted connectivity to
          the reader's own AWS account before any AWS call — the exact defect
          DataSourceIndicator's header comment was written to eliminate.
          Coverage needs a control-to-evidence mapping and an artifact store;
          neither exists, so no number is rendered. Per-source reachability IS
          measured and is shown by the DataSourceIndicator panel below. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-lg bg-slate-100 flex items-center justify-center text-slate-500 flex-shrink-0">
            <Icon name="information-circle" className="w-4 h-4" />
          </div>
          <div className="flex-1">
            <h3 className="text-base font-semibold text-slate-900">Evidence coverage is not measured</h3>
            <p className="text-sm text-slate-600 mt-1 max-w-3xl">
              AVA holds no control-to-evidence mapping and no evidence artifact store, so coverage percentage,
              collected-artifact counts, and gap counts cannot be stated. They are shown as not measured rather
              than estimated. What <em>is</em> measured — whether each AWS evidence source can actually be read —
              is below.
            </p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4">
              {[
                { label: 'Control Coverage', need: 'needs a control-to-evidence mapping' },
                { label: 'Evidence Artifacts', need: 'needs an artifact store that counts them' },
                { label: 'Evidence Gaps', need: 'derived from coverage — same prerequisite' },
              ].map(m => (
                <div key={m.label} className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-[10px] uppercase tracking-wide text-slate-400">{m.label}</div>
                  <div className="text-2xl font-semibold text-slate-400 mt-0.5">—</div>
                  <div className="text-[10px] text-slate-500 mt-1">Not measured · {m.need}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Expected evidence by layer — a reference taxonomy, not a measurement.
          The three hardcoded coverage percentages (85 / 80 / 68) and their
          progress bars are gone, as is the Collected-vs-Gaps split: nothing
          measured which of these artifacts AVA actually holds, so a green
          check beside "Guardrail configs" asserted a collection that was
          never verified. Both lists are merged below — no content lost, no
          per-artifact status claimed. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6">
        <div className="flex items-center gap-3">
          <h3 className="text-base font-semibold text-slate-900">Expected Evidence by Layer</h3>
          <MockDataBadge integration="Reference taxonomy — per-artifact collection status is not measured" />
        </div>
        <p className="text-xs text-slate-500 mt-1 mb-4">
          The artifact types each Trust Stack layer is expected to produce. Whether AVA currently holds any
          given artifact is not asserted here — that needs the control-to-evidence mapping noted above.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {[
            { layer: 'L1 · Foundation', color: '#1e3a8a', expected: ['Guardrail configs', 'Agent registry', 'Cedar policies', 'MCP tool inventory', 'Data classification labels'] },
            { layer: 'L2 · Production', color: '#1d4ed8', expected: ['Model evaluations', 'Use case assessments', 'Risk tiering', 'Deployment logs', 'Challenger model tests', 'DDQ responses'] },
            { layer: 'L3 · Scale', color: '#3b82f6', expected: ['CloudWatch metrics', 'Cost allocations', 'Incident reports', 'Audit trail', 'Red team results', 'Bias testing', 'Explainability reports', 'Safety case docs'] },
          ].map(l => (
            <div key={l.layer} className="rounded-xl border-2 p-4" style={{ borderColor: `${l.color}30`, borderLeftWidth: '4px', borderLeftColor: l.color }}>
              <div className="flex items-center justify-between mb-3">
                <span className="text-sm font-semibold text-slate-800">{l.layer}</span>
                <span className="text-[10px] uppercase tracking-wide text-slate-400">{l.expected.length} types</span>
              </div>
              {/* Neutral bullets on purpose: a check or a warning glyph would
                  re-assert the collection status this section cannot measure. */}
              <div>
                {l.expected.map(item => (
                  <div key={item} className="flex items-center gap-2 text-[11px] text-slate-600 py-0.5">
                    <span className="w-1 h-1 rounded-full bg-slate-300 flex-shrink-0" />
                    {item}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Evidence sources — measured, not asserted.
          This section used to list eight sources with invented artifact
          counts (1247 / 89 / 23 / 12 / 30 / 8 / 15 / 6) and a hardcoded
          `status` that rendered an emerald dot plus the literal word "LIVE"
          on six of the eight rows — item 1's defect, repeated per row. It is
          now the shared DataSourceIndicator, which derives every status from
          one real AWS call per source via
          GET /api/v1/govern/data-sources/status and renders "Not probed" for
          anything it cannot measure. Reachability is all that endpoint knows;
          it is deliberately NOT stretched into artifact counts, which nothing
          measures. No local copy of the catalog or the counting rules is kept
          here — divergent counting rules in a sibling component are what
          produced the original "47/50 connected" claim. */}
      <div>
        <h3 className="text-base font-semibold text-slate-900">Evidence Sources</h3>
        <p className="text-xs text-slate-500 mt-1 mb-3">
          Measured reachability of every AWS source the Govern module names — one real AWS call each. This says
          whether a source can be read, not how many evidence artifacts it holds.
        </p>
        <DataSourceIndicator />
      </div>
    </div>
  );
}

/**
 * ExecutiveReadinessView — the admission ledger, rendered.
 *
 * ZERO FETCHES. No `useEffect`, no `Api.` call, no `fetch(`. That is a property the executive
 * workspace depends on, not an accident: this is the one view on a sub-second workspace that
 * does not have to clear the sub-second bar, because it does not read anything.
 *
 * NO LIVENESS BADGE, DELIBERATELY, and this is the hardest honest call in the file. The figures
 * below ARE measurements — host curls and the backend pre-warmer's own log, on a named date —
 * but they are RECORDED measurements, not a live read taken at render time. A `LiveDataBadge`
 * would claim this page just measured them, which it did not. A `MockDataBadge` would call real
 * measurements seeded, which they are not. `PendingDataBadge` describes a read in flight and
 * there is no read. So the view states its provenance in prose, including the date, and renders
 * no pill — the same choice `EvidenceView` makes for its structurally-unmeasurable sections,
 * for the same reason: there is no correct badge, and inventing one is worse than the absence.
 *
 * It replaces a card on the chooser that argued this workspace should not exist. That argument
 * was built on COLD figures for endpoints the backend pre-warms, which is a real effect — but
 * it discarded the one surface that does clear the bar unconditionally. Its conclusion is
 * DESCRIBED here and deliberately not quoted: a verbatim copy of a retracted claim is what the
 * next author finds and restates, which is how one false sentence reached six rendered strings
 * and six comments in this module before. The content worth keeping was the ledger, so the
 * ledger moved in here and the verdict went.
 */
function ExecutiveReadinessView() {
  const { admitted, admittedReads, admittedNoRead, excluded, total } = executiveAdmissions();

  // The surface's own label, so this view and the tab row cannot disagree about what a
  // surface is called. `TABS` covers every `AuditView` by construction and a gate holds that,
  // so the fallback is unreachable; it is here to keep the render path total rather than to
  // supply a value anyone should ever see.
  const labelOf = (view: AuditView): string => BY_ID.get(view)?.label ?? view;

  const Section = ({
    rulings,
    tone,
  }: {
    rulings: readonly ExecutiveRuling[];
    tone: 'admitted' | 'excluded';
  }) => (
    // THREE columns at `lg` for the exclusions, two for the admissions. Measured, not styled
    // by eye: at two columns the nine exclusion tiles made five rows and the last one sat at
    // y=1106 on a 1000px viewport. A tile below the fold has been reported as "missing" by a
    // reader in this repo before, so the grid is shaped to the count.
    <div
      className={`grid grid-cols-1 md:grid-cols-2 gap-2 ${
        tone === 'excluded' ? 'lg:grid-cols-3' : ''
      }`}
    >
      {rulings.map((r) => (
        <div
          key={r.view}
          data-executive-ruling={r.view}
          data-executive-admitted={r.admitted ? 'true' : 'false'}
          className={`p-3 rounded-lg border ${
            tone === 'admitted'
              ? 'bg-blue-50/60 border-blue-200'
              : 'bg-slate-50 border-slate-200'
          }`}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-slate-900">{labelOf(r.view)}</span>
            <span
              className={`text-[11px] font-mono shrink-0 ${
                tone === 'admitted' ? 'text-blue-700' : 'text-rose-700'
              }`}
            >
              {r.measured}
            </span>
          </div>
          {/* The endpoint the figure is about. `=== null` explicitly: a surface that reads
              nothing says so, rather than rendering a blank line that reads as "we did not
              record which endpoint this was". */}
          <div className="text-[10px] font-mono text-slate-400 mt-0.5">
            {r.reads === null ? 'reads nothing' : r.reads}
          </div>
          <p className="text-[10px] text-slate-500 mt-1 leading-snug">{r.method}</p>
        </div>
      ))}
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-start gap-3">
          <div className="p-1.5 rounded-lg bg-blue-50 border border-blue-100 shrink-0">
            <Icon name="clock" className="w-4 h-4 text-blue-600" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              What this workspace can carry, and what it cannot
            </h2>
            <p className="text-sm text-slate-600 mt-1 max-w-3xl">
              This workspace has one hard contract: <span className="font-medium">sub-second
              reads only</span>. A slow read anywhere in a workspace poisons every later click
              in it through threadpool saturation, so admission is decided by measurement.
              {/* Noun phrases, not sentences with verbs: "1 have a read" and "1 are
                  admitted" is what a count-agnostic verb gets you, and pluralising three
                  clauses by hand is three more things to get wrong. */}
              {' '}Across all {total} audit surfaces:{' '}
              <span className="font-medium">{admittedReads.length}</span> with a read that
              clears the bar, <span className="font-medium">{admittedNoRead.length}</span>{' '}
              admitted for reading nothing at all, and{' '}
              <span className="font-medium">{excluded.length}</span> excluded.
            </p>
            <p className="text-[11px] text-slate-500 mt-2 max-w-3xl leading-relaxed">
              Every figure below carries the method that produced it, because several are
              actively misleading without one. These are measurements recorded on 2026-10-27 —
              host curls against the running container, plus the backend pre-warmer&rsquo;s own
              log — not a read this page took just now, which is why it shows no liveness
              badge: there is no correct one for a recorded measurement.
            </p>
          </div>
        </div>
      </div>

      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-center gap-2 mb-1">
          <Icon name="check-circle" className="w-4 h-4 text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-900">Admitted to this workspace</h3>
        </div>
        <p className="text-xs text-slate-500 mb-3 max-w-3xl">
          A read is admitted only if it is sub-second <em>unconditionally</em>. A pre-warmed
          read is not a sub-second read — it is a read that is usually fast, and the
          pre-warmer was logging <span className="font-mono text-[11px]">thin</span> and{' '}
          <span className="font-mono text-[11px]">LOSING</span> against its own TTL floor when
          these were taken.
        </p>
        <Section rulings={admitted} tone="admitted" />
      </div>

      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-center gap-2 mb-1">
          <Icon name="eye-slash" className="w-4 h-4 text-slate-400" />
          <h3 className="text-sm font-semibold text-slate-900">
            Not reachable from here, and why
          </h3>
        </div>
        <p className="text-xs text-slate-500 mb-3 max-w-3xl">
          Each of these is reachable from the Operator or Assurance workspace, where no latency
          contract applies. None is hidden; they are simply not one click from a page that
          promises sub-second reads.
        </p>
        <Section rulings={excluded} tone="excluded" />
      </div>
    </div>
  );
}

/**
 * The panel for a view. One switch, so a view id can only ever render one body.
 *
 * The three AGENTSEC05 pages are mounted with `embedded` so they drop their own page header
 * (an `<h1>` and a back-link) and fit as a tab. They keep their own badge, their own Re-read
 * control and — for the trace explorer — their own window selector; see AuditEmbedLayout.
 */
function AuditViewBody({ view }: { view: AuditView }) {
  switch (view) {
    case 'trail':
      return <TrailView />;
    case 'candidates':
      return <CandidateIncidents />;
    case 'ai-activity':
      return <LiveAiActivity />;
    case 'posture':
      return <NonRepudiationPosture embedded />;
    case 'conformance':
      return <AgentSec05Conformance embedded />;
    case 'traces':
      return <AgentTraceExplorer embedded />;
    case 'sessions':
      return <AgentSessionExplorer embedded />;
    case 'policy':
      return <PolicyObservability hours={24} maxEvents={10} />;
    case 'evidence':
      return <EvidenceView />;
    case 'ct-lake':
      return <LiveCtLakeActivity />;
    case 'metrics':
      // Metrics only — the full event timeline lives in the Audit Trail view.
      return <AuditMetricsPanel showTrail={false} />;
    case 'readiness':
      return <ExecutiveReadinessView />;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// THE WORKSPACE SHELL
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * One persona workspace.
 *
 * The active view is DERIVED from the URL and is deliberately not state. `OperationsLanding`
 * documents why at length, measured with Playwright: with `useState(initial)` plus a
 * `[tabParam]` effect, a cross-workspace redirect reuses the same component instance (same
 * type, same position), so neither the initialiser nor the effect re-runs and the wrong panel
 * renders under a URL that asked for a different one, with no tab highlighted. Deriving
 * removes the class of bug rather than one instance of it, because there is no second copy of
 * the answer that can disagree with the URL.
 */
export function AuditWorkspace({ workspace }: { workspace: AuditWorkspaceId }) {
  const [searchParams, setSearchParams] = useSearchParams();

  const config = WORKSPACE_BY_ID.get(workspace);
  const tabParam = searchParams.get('tab');

  const handleViewChange = (view: AuditView) => {
    // The URL is the only writer. `replace` so a run of tab clicks does not become a run of
    // history entries the back button has to walk out of.
    const params = new URLSearchParams(searchParams);
    params.set('tab', view);
    setSearchParams(params, { replace: true });
  };

  if (config === undefined) return <Navigate to="/govern/audit" replace />;

  const allowed = auditViewsOf(workspace);

  // A `?tab=` naming a real view that lives in ANOTHER workspace is sent to that workspace
  // rather than silently falling back to this one's default. Without this,
  // `/govern/audit/operator?tab=traces` would quietly render the Audit Trail — a wrong panel
  // under a URL that asked for a specific one. It also makes every legacy `?tab=` URL
  // self-correcting on any workspace path.
  if (isAuditView(tabParam) && !allowed.includes(tabParam)) {
    return <Navigate to={auditHubHref(tabParam)} replace />;
  }

  // A `?tab=` that does not name any view at all falls back to this workspace's own default
  // — never to a hardcoded panel id. The param is left in the URL rather than stripped,
  // because the workspace path already tells the reader where they are, and rewriting the
  // URL during render is what the chooser does (see below) where there is no other signal.
  const activeView: AuditView =
    isAuditView(tabParam) && allowed.includes(tabParam) ? tabParam : config.defaultView;

  return (
    <div className="min-h-[calc(100vh-4rem)]">
      {/* Header. Sticky and short, so the tab row is on screen at every scroll position —
          the defect this replaces had the view switcher at y=2640 on a 1000px viewport. */}
      <div className="border-b border-slate-200/60 bg-white/60 backdrop-blur-sm sticky top-0 z-20">
        <div className="max-w-[1600px] mx-auto px-6 py-3">
          <div className="flex items-start justify-between gap-4 mb-2.5">
            <div className="flex items-center gap-3 min-w-0">
              <Link
                to="/govern/audit"
                title="All Audit & Incidents workspaces"
                className="text-slate-400 hover:text-slate-600 transition-colors shrink-0"
              >
                <Icon name="arrow-left" className="w-4 h-4" />
              </Link>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-lg font-semibold text-slate-900">
                    Audit &amp; Incidents
                    <span className="text-slate-300 font-normal mx-1.5">/</span>
                    {config.label}
                  </h1>
                  <CoreBadge module="audit" compact />
                  {/* No workspace-level data badge, deliberately.
                   *
                   * A single badge spanning these views cannot be truthful in either
                   * direction: Live would over-claim the seeded and the unmeasurable ones,
                   * Demo would under-claim the measured ones. These surfaces read different
                   * AWS services — and one of them (`readiness`) reads none at all. The count
                   * is deliberately NOT restated here: it is `TABS.length`, nothing imports an
                   * ordinal, and this file has already lost one such claim to drift. Each view
                   * already badges its own sources, so
                   * liveness is stated where it can be stated accurately — per view — and
                   * the header says so rather than inventing an aggregate. */}
                  <span
                    className="text-[10px] text-slate-500 px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200"
                    title="Data provenance is reported per view, because these surfaces read different AWS services and are independently live, seeded or structurally unmeasurable. A single badge here would over-claim or under-claim most of them."
                  >
                    Source varies by view
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5 truncate">{config.blurb}</p>
              </div>
            </div>
          </div>

          {/* Workspace switcher and view tabs share ONE wrapping row, to keep the sticky
              header short. `flex-wrap` is load-bearing: without it the row overflows the
              sticky header and the last controls become unreachable rather than wrapping. */}
          <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
            <div
              className="flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-100/80 border border-slate-200/70 shrink-0"
              role="tablist"
              aria-label="Audit & Incidents workspace"
            >
              {AUDIT_WORKSPACES.map((w) => (
                <Link
                  key={w.id}
                  to={`/govern/audit/${w.id}`}
                  data-audit-workspace={w.id}
                  aria-current={w.id === workspace ? 'page' : undefined}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                    w.id === workspace
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                  title={w.persona}
                >
                  {w.label}
                </Link>
              ))}
            </div>

            <div className="h-5 w-px bg-slate-200 shrink-0" />

            {config.groups.map((group, gi) => (
              <div key={group.label ?? `g${gi}`} className="flex items-center gap-0.5 flex-wrap">
                {group.label !== null && (
                  <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mr-1.5">
                    {group.label}
                  </span>
                )}
                {group.views.map((view) => {
                  const t = BY_ID.get(view);
                  if (t === undefined) return null;
                  const isActive = activeView === view;
                  return (
                    <button
                      key={view}
                      type="button"
                      onClick={() => handleViewChange(view)}
                      data-audit-view={view}
                      aria-current={isActive ? 'page' : undefined}
                      // The measured read cost, with its method, in the tooltip. A reader who
                      // wonders why Posture is not on the Executive workspace can find the
                      // answer on the tab itself.
                      title={`Measured read cost — ${t.cost}`}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-sm font-medium border-b-2 transition-colors ${
                        isActive
                          ? config.activeClass
                          : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
                      }`}
                    >
                      <Icon name={t.icon} className="w-4 h-4" />
                      {t.label}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="max-w-[1600px] mx-auto px-6 py-6">
        <div data-audit-active-view={activeView}>
          <AuditViewBody view={activeView} />
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// THE CHOOSER
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * `/govern/audit` — the persona chooser.
 *
 * This page issues ZERO API calls, which is the whole point of it. It replaces a landing that
 * fired four of this module's reads before the reader had chosen anything — including a 1.55s
 * uncached policy read and a billed CloudTrail Lake query — on every arrival from the Govern
 * landing, the sidebar, the Command Center tiles and the dozen in-app links to `/govern/audit`,
 * none of which know which persona is reading. Threadpool saturation, not endpoint cost, is
 * what makes this module slow, so the cheapest possible landing is also the one that makes the
 * next click fast.
 *
 * It renders no number and no liveness badge, so there is nothing here that could fall through
 * to a reassuring verdict — or an alarming one.
 *
 * `UnifiedGuide` and `DataSourceInfo` are mounted here rather than on every workspace because
 * both are static content that issues no fetch (verified: neither file contains a `useEffect`,
 * an `Api.` call or a `fetch(`), and because repeating them on both workspaces would put
 * module-level reference material above persona-level work three times over.
 */
export default function AuditIncidents() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');

  // Derived once. Three numbers reach the screen from it and they have to be one split, not
  // three independent filters that a future edit could desynchronise.
  const admissions = executiveAdmissions();

  // A legacy `/govern/audit?tab=<view>` deep link resolves to that view's canonical
  // workspace. Every such URL in the app keeps working, and `auditHubHref` is the only
  // place the mapping is written down.
  if (isAuditView(tabParam)) {
    return <Navigate to={auditHubHref(tabParam)} replace />;
  }

  // An unrecognised `?tab=` is STRIPPED rather than ignored. Leaving `?tab=reports` in the
  // address bar while rendering something else is the quiet failure that hid a dead link:
  // the URL asserted a view the module never had. Dropping the param makes the landing
  // honest and the deep link's breakage visible to whoever follows it. Only `tab` is
  // touched — other params (`?deployment=`, `?filter=`) are inert here but are not this
  // function's to delete.
  //
  // IN AN EFFECT, NOT IN RENDER. The first version of this called `setSearchParams` straight
  // from the render body, and it silently did nothing: a state update issued during render is
  // not a navigation, so `/govern/audit?tab=reports` kept its dead param in the address bar.
  // Measured with Playwright — the URL came back unchanged — which is the only reason it was
  // caught, because nothing about the rendered page looks different either way.
  useEffect(() => {
    if (tabParam !== null && !isAuditView(tabParam)) {
      const next = new URLSearchParams(searchParams);
      next.delete('tab');
      setSearchParams(next, { replace: true });
    }
  }, [tabParam, searchParams, setSearchParams]);

  return (
    <div className="min-h-[calc(100vh-4rem)]">
      <div className="border-b border-slate-200/60 bg-white/60 backdrop-blur-sm">
        <div className="max-w-[1600px] mx-auto px-6 py-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <Link
                to="/govern"
                className="text-slate-400 hover:text-slate-600 transition-colors"
              >
                <Icon name="arrow-left" className="w-4 h-4" />
              </Link>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-xl font-semibold text-slate-900">Audit &amp; Incidents</h1>
                  <CoreBadge module="audit" />
                </div>
                <p className="text-sm text-slate-500 mt-0.5">
                  {TABS.length} audit surfaces, split by who reads them. Pick a workspace.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-[1600px] mx-auto px-6 py-6 space-y-6">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          {AUDIT_WORKSPACES.map((w) => (
            <Link
              key={w.id}
              to={`/govern/audit/${w.id}`}
              data-audit-workspace-card={w.id}
              className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 hover:shadow-md hover:border-slate-300 transition-all flex flex-col"
            >
              <div className="flex items-center gap-2.5 mb-2">
                <div className={`p-1.5 rounded-lg border ${w.cardIconClass}`}>
                  <Icon name={w.icon} className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">{w.label}</h2>
                  <p className="text-[11px] text-slate-400">{w.persona}</p>
                </div>
              </div>
              <p className="text-xs text-slate-500 leading-relaxed mb-3">{w.blurb}</p>
              <div className="mt-auto space-y-1.5">
                {w.groups.map((group, gi) => (
                  <div key={group.label ?? `g${gi}`} className="flex items-baseline gap-2">
                    {group.label !== null && (
                      <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider w-16 shrink-0">
                        {group.label}
                      </span>
                    )}
                    <span className="text-[11px] text-slate-600">
                      {group.views
                        .map((v) => BY_ID.get(v)?.label)
                        .filter((l): l is string => l !== undefined)
                        .join(' · ')}
                    </span>
                  </div>
                ))}
              </div>
            </Link>
          ))}
        </div>

        {/* THE EXECUTIVE WORKSPACE'S LATENCY CONTRACT, SUMMARISED — AND A POINTER TO THE
         * LEDGER RATHER THAN A SECOND COPY OF IT.
         *
         * This card REPLACES one that argued the executive workspace should not exist. That
         * card's verdict is gone because it was wrong: it was reasoned from COLD figures for
         * endpoints the backend pre-warms, which is a real effect, but it threw away the one
         * surface that does clear the bar unconditionally. Its LEDGER was the part worth
         * keeping, and the ledger is now a tab of the workspace it describes
         * (`/govern/audit/executive?tab=readiness`), where the reader who cares is standing.
         *
         * Two counts and the headline exclusions only, derived from `executiveAdmissions()`.
         * No per-surface table here: a hand-made second copy on the chooser is exactly how a
         * correction lands in one place and gets re-introduced in another.
         *
         * The BUILDER workspace AI Ops has and audit does not is a genuine and separate
         * absence. It is deliberately NOT argued here and never was: it is a scope decision
         * (that workspace covers resource-level attribution of an engineer's own agents, which
         * nobody arrives at an audit trail asking for), and a reader who saw a latency argument
         * over the builder gap would conclude attribution is a latency problem. It is recorded
         * in this file's docblock, which is where a scope decision belongs. */}
        <Link
          to={auditHubHref('readiness')}
          data-audit-executive-contract="1"
          className="block bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 hover:shadow-md hover:border-slate-300 transition-all"
        >
          <div className="flex items-center gap-2 mb-1">
            <Icon name="clock" className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-semibold text-slate-900">
              The Executive workspace is sub-second reads only
            </h2>
            <Icon name="arrow-right" className="w-3 h-3 text-slate-400" />
          </div>
          <p className="text-xs text-slate-500 max-w-3xl leading-relaxed">
            A slow read anywhere in a workspace poisons every later click in it through
            threadpool saturation, so admission to the leadership page is decided by
            measurement. Across all {admissions.total} audit surfaces:{' '}
            <span className="font-medium">{admissions.admittedReads.length}</span> with a read
            that clears the bar,{' '}
            <span className="font-medium">{admissions.admittedNoRead.length}</span> admitted for
            reading nothing at all, and{' '}
            <span className="font-medium">{admissions.excluded.length}</span> excluded. Two of
            the exclusions are worth knowing before you go looking for them:{' '}
            <span className="font-medium">Agent Trace Explorer</span> is multi-second on both
            of two consecutive reads (7.8&nbsp;s then 5.8&nbsp;s), so it is not a caching
            artefact, and <span className="font-medium">Activity Denominators</span> runs a
            BILLED CloudTrail Lake query. Both stay reachable from Assurance, where no latency
            contract applies. The full ledger — every surface, its figure and the method behind
            it — is the Executive workspace&rsquo;s own Readiness tab.
          </p>
        </Link>

        {/* Unified Guide: How to Use + Make Live in AWS. Zero-fetch, so it belongs on the
            chooser rather than on both workspaces. */}
        <UnifiedGuide {...AUDIT_GUIDE} />

        {/* Where the ADJACENT surfaces are.
         *
         * The three AGENTSEC05 pages also keep their own standalone routes, and those URLs
         * are linked from elsewhere in the app, so they are named here as well as being tabs
         * of the Assurance workspace. `/govern/operations/assurance?tab=evidence` is a
         * genuinely different surface with a confusingly similar name, which is exactly why
         * it is worth naming. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
          <h2 className="text-sm font-semibold text-slate-900 mb-1">Adjacent, and easily confused</h2>
          <p className="text-xs text-slate-500 mb-3">
            Surfaces frequently looked for here that live elsewhere, and the standalone routes
            the Assurance tabs also serve.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <Link
              to="/govern/operations/assurance?tab=evidence"
              className="p-3 rounded-lg border border-slate-200 hover:border-slate-300 hover:bg-slate-50/70 transition-colors"
            >
              <div className="flex items-center gap-2 mb-0.5">
                <Icon name="clipboard-document-check" className="w-3.5 h-3.5 text-emerald-600" />
                <span className="text-xs font-medium text-slate-900">AI Ops · Audit Evidence</span>
                <Icon name="arrow-right" className="w-3 h-3 text-slate-400" />
              </div>
              <p className="text-[11px] text-slate-500 leading-snug">
                A different surface with a similar name: operational control evidence in the
                AI Ops hub. This module&rsquo;s Evidence tab is about which AWS evidence
                sources can be read at all.
              </p>
            </Link>
            <Link
              to="/govern/operations/assurance?tab=investigations"
              className="p-3 rounded-lg border border-slate-200 hover:border-slate-300 hover:bg-slate-50/70 transition-colors"
            >
              <div className="flex items-center gap-2 mb-0.5">
                <Icon name="magnifying-glass" className="w-3.5 h-3.5 text-indigo-600" />
                <span className="text-xs font-medium text-slate-900">Investigation Queue</span>
                <Icon name="arrow-right" className="w-3 h-3 text-slate-400" />
              </div>
              <p className="text-[11px] text-slate-500 leading-snug">
                Things still being looked into. The Operator workspace&rsquo;s Candidate
                Incidents is the upstream feed of errored AI calls awaiting review.
              </p>
            </Link>
            <div className="p-3 rounded-lg border border-dashed border-slate-300 bg-slate-50/50">
              <div className="flex items-center gap-2 mb-0.5">
                <Icon name="link" className="w-3.5 h-3.5 text-slate-400" />
                <span className="text-xs font-medium text-slate-600">Standalone AGENTSEC05 routes</span>
              </div>
              <p className="text-[11px] text-slate-500 leading-snug">
                <Link to="/govern/audit/posture" className="underline hover:text-slate-700">posture</Link>,{' '}
                <Link to="/govern/audit/conformance" className="underline hover:text-slate-700">conformance</Link>{' '}
                and{' '}
                <Link to="/govern/audit/traces" className="underline hover:text-slate-700">traces</Link>{' '}
                still answer on their own URLs, because they are linked from elsewhere. Same
                components, same measurements — only the page wrapper differs.
              </p>
            </div>
          </div>
        </div>

        {/* Data Source Info Panel. Zero-fetch reference content. */}
        <DataSourceInfo
          pageId="audit"
          pageTitle="Audit & Incidents"
          sources={getPageDataSources('audit')}
        />
      </div>
    </div>
  );
}
