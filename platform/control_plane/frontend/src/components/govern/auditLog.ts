/**
 * auditLog — shared audit / decision store for the Govern module.
 *
 * Backend-first with graceful mock fallback (mirrors useAgentRegistry's
 * live-or-mock pattern): on first use we fetch the append-only audit log from
 * the control-plane backend (GET /govern/audit/events). If the backend is
 * unreachable or the table isn't provisioned (local dev), we fall back to the
 * static mock seed so the demo still works offline.
 *
 * Appends (e.g. a Handoff Workspace decision) POST to the backend; on success
 * we prepend the persisted event to the local snapshot; on failure we still
 * prepend locally (and persist to sessionStorage) so the demo UX never blocks.
 *
 * Security: Uses sessionStorage (not localStorage) so actor names are not
 * persisted beyond the browser session.
 *
 * Exposed via useSyncExternalStore so any mounted view (Audit & Incidents,
 * Handoff Workspace) sees the same live stream.
 */
import { useSyncExternalStore } from 'react';
import { AUDIT_EVENTS, type AuditEvent } from './mockData';
import { governAuditApi, type GovernAuditEventCreate, type GovernAuditFeed } from '../../api/client';

const STORAGE_KEY = 'ava_govern_audit_appended';

function loadAppended(): AuditEvent[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as AuditEvent[]) : [];
  } catch {
    return [];
  }
}

// Locally-appended events (offline fallback / optimistic), newest-first.
let appended: AuditEvent[] = loadAppended();

/**
 * THE IDS OF EVENTS THAT ARE ON SCREEN BUT NOT KNOWN TO BE IN THE AUDIT LOG.
 *
 * This closes the caveat that `getIsLive`'s doc comment has been carrying: `computeSnapshot`
 * prepends optimistically-`appended` events, and they STAY in the snapshot when their POST
 * failed. So a trail badged "Live · read from the audit table" was rendering, in one
 * undifferentiated list, rows that came back from DynamoDB and rows that exist only in this
 * browser tab's sessionStorage and may never have reached a server at all.
 *
 * That is a fabricated-evidence defect, not a cosmetic one. The trail on /govern/audit is
 * described on screen as the examiner trail, and `exportEvidenceBundle` writes a
 * `recordSource` naming `GET /api/v1/govern/audit/events` — so an unpersisted row could be
 * exported, handed to an auditor, and assert that the control-plane audit log was its source.
 *
 * A SET OF IDS, not a field on AuditEvent, deliberately: `AuditEvent` is declared in
 * mockData.ts and widening it there would push an optional flag onto every seeded fixture
 * and every consumer of the type. The provenance of a row is a property of THIS STORE's
 * knowledge, not of the event.
 *
 * Rehydrated from sessionStorage as unpersisted, which is the honest default: a row that was
 * buffered to sessionStorage got there because the POST had not succeeded yet, and a page
 * reload destroys any knowledge of whether it later did.
 */
let unpersistedIds: ReadonlySet<string> = new Set(appended.map(e => e.id));

function setUnpersisted(next: Set<string>): void {
  // A fresh Set object every time, because useSyncExternalStore compares snapshots by
  // reference and would not re-render on an in-place mutation.
  unpersistedIds = next;
}
// Events fetched from the backend, newest-first. Empty until a successful fetch.
let remote: AuditEvent[] = [];
// Have we RECEIVED a payload from the backend? Drives seed-vs-remote base.
//
// NOTE this is deliberately NOT the liveness flag any more. It answers "do we have rows to
// show", which is a different question from "was the audit table read" — see `provenance`.
let remoteLoaded = false;
let loading = false;

/**
 * THE AUDIT STORE'S OWN PROVENANCE, as reported by the backend.
 *
 * `remoteLoaded` used to BE the liveness flag, and it is true as soon as the HTTP call
 * returns. But `GET /govern/audit/events` serves an in-memory buffer at HTTP 200 when the
 * DynamoDB query throws, so "the call returned" and "the table was read" are different
 * facts and the product was publishing the first as the second.
 *
 * Measured on /govern/audit, three reloads, identical data state: "Live (Audit API)",
 * then "Demo", then "Live (Audit API)". The flip is a render race — `remoteLoaded` is
 * module-global and flips when the fetch resolves, so whether a reader saw Live or Demo
 * depended on paint timing, not on anything about the data. Either reading was a guess.
 *
 * `null` until a payload arrives: nothing has been measured, and that is distinct from
 * both a live read and a failed one.
 */
let provenance: GovernAuditFeed | null = null;

const listeners = new Set<() => void>();

/**
 * THE BADGE RULE for the audit feed, as a pure function so it can be tested and cannot
 * drift between the surfaces that render it.
 *
 * Three states, never two:
 *   'unmeasured' — no payload, or the table did not answer (the backend served its
 *                  in-memory buffer at HTTP 200). A failed read must never look like a
 *                  measured zero.
 *   'seeded'     — the table DID answer, but some of what came back is demo seed data
 *                  (the graduation backfill writes dated APPROVAL events). Measured AND
 *                  seeded is a Demo badge, not a Live one.
 *   'live'       — the table answered and every row is recorded. `total: 0` lands here:
 *                  an empty table that answered is a MEASURED ZERO and stays Live.
 *
 * Same `live && seeded === 0` convention as operations/incidentProvenance.ts.
 */
export type AuditBadgeState = 'live' | 'seeded' | 'unmeasured';

export function auditBadgeState(p: GovernAuditFeed | null): AuditBadgeState {
  // `=== true` explicitly: `null?.live` is undefined, and `!p.live` would also catch a
  // missing field, but being explicit keeps "absent" and "false" from merging silently.
  if (p === null || p.live !== true) return 'unmeasured';
  // `=== 0` not `!p.seeded`: identical here, but the explicit form is the house rule and
  // it survives `seeded` ever becoming nullable.
  return p.seeded === 0 ? 'live' : 'seeded';
}

function computeSnapshot(): AuditEvent[] {
  // Base is the backend log once loaded; otherwise the static mock seed.
  const base = remoteLoaded ? remote : AUDIT_EVENTS;
  // De-dupe by id so an optimistically-appended event isn't shown twice after
  // it also comes back from the backend on a later refresh.
  const seen = new Set(base.map(e => e.id));
  const extras = appended.filter(e => !seen.has(e.id));
  return [...extras, ...base];
}

let snapshot: AuditEvent[] = computeSnapshot();

function emit() {
  snapshot = computeSnapshot();
  listeners.forEach(l => l());
}

/**
 * Fetch the audit log from the backend once; fall back to mock on failure.
 *
 * Reads `/events/feed`, which carries the honest-degrade triple and the seeded count,
 * rather than the bare-list route whose HTTP 200 says nothing about the table.
 */
async function loadRemote(): Promise<void> {
  if (remoteLoaded || loading) return;
  loading = true;
  try {
    const feed = await governAuditApi.listFeed();
    remote = feed.events as AuditEvent[];
    provenance = feed;
    remoteLoaded = true;
    // Clear sessionStorage-buffered appends that are now durably in the backend.
    appended = appended.filter(a => !remote.some(r => r.id === a.id));
    try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(appended)); } catch { /* noop */ }
    emit();
  } catch {
    // Backend offline or route missing — stay on the mock seed. `provenance` stays null,
    // which is the honest state: nothing was measured. It is NOT set to a zeroed object,
    // because that would be indistinguishable from a table that answered empty.
  } finally {
    loading = false;
  }
}

/** Append an audit event: POST to backend, optimistically update locally. */
export async function appendAuditEvent(event: AuditEvent): Promise<void> {
  // Optimistic: show it immediately (and buffer to sessionStorage as a fallback).
  appended = [event, ...appended];
  // Not persisted UNTIL the POST returns. This is set before the await, not after the catch,
  // so the row is honest for the whole in-flight window rather than only once it has failed.
  setUnpersisted(new Set(unpersistedIds).add(event.id));
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(appended)); } catch { /* noop */ }
  emit();

  // Persist to backend. On success, replace the optimistic entry with the
  // server-assigned record (canonical id/ts).
  try {
    const payload: GovernAuditEventCreate = {
      category: event.category,
      severity: event.severity,
      actor: event.actor,
      summary: event.summary,
      action: event.action,
      agent: event.agent,
      evidence: event.evidence,
      decisionContext: event.decisionContext,
    };
    const saved = await governAuditApi.append(payload);
    appended = appended.map(a => (a.id === event.id ? (saved as AuditEvent) : a));
    // The server accepted it, so it IS in the audit log now. Clear the optimistic id AND
    // make sure the server-assigned id is not in the set either — the row is swapped for the
    // persisted record above, so carrying the old id would mark nothing while leaving the set
    // growing forever.
    {
      const next = new Set(unpersistedIds);
      next.delete(event.id);
      next.delete((saved as AuditEvent).id);
      setUnpersisted(next);
    }
    try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(appended)); } catch { /* noop */ }
    emit();
  } catch {
    // Backend unavailable — the optimistic local entry stays ON SCREEN, and its id stays in
    // `unpersistedIds` so every surface rendering it can say so. It is deliberately NOT
    // removed from the list: dropping a governance decision the operator just recorded would
    // lose it silently, which is worse than showing it with an honest marker.
    emit();
  }
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  // Kick off a backend load the first time anything subscribes.
  void loadRemote();
  return () => listeners.delete(cb);
}

function getSnapshot(): AuditEvent[] {
  return snapshot;
}

/**
 * True only when the audit TABLE answered — not merely when the HTTP call returned.
 *
 * This used to be `return remoteLoaded`, i.e. "the request completed". The backend serves
 * an in-memory buffer at HTTP 200 when its DynamoDB query throws, so that flag reported
 * Live for a read that never touched the audit log. It now reads the backend's own `live`,
 * which is false on the buffer path.
 *
 * An empty array from a LIVE read is still a MEASURED ZERO: the store was read and it
 * holds nothing. That is why this is not gated on `remote.length > 0` — doing so would
 * make an empty-but-healthy store report "Demo" AND put the `AUDIT_EVENTS` fixture back
 * on screen (see `computeSnapshot`), which is a fabricated incident count with a
 * different badge over it. The distinction the old flag could not express was
 * failed-read vs measured-zero, and that is what the backend triple supplies.
 *
 * THE CAVEAT THIS COMMENT USED TO CARRY IS NOW CLOSED — do not re-introduce it. It read:
 * "`computeSnapshot` prepends optimistically-`appended` events, which stay in the snapshot
 * even when their POST failed ... in one list, with no visual distinction. The append path
 * has to carry its own per-event persisted flag to fix that properly."
 *
 * That flag now exists. It is `unpersistedIds` (see its comment above) plus
 * `useUnpersistedAuditIds()` / `isUnpersistedAuditEvent()`, and AuditIncidents.tsx renders a
 * "Not persisted" marker on the row, a warning in the drawer, and a distinct `recordSource`
 * in the export. What REMAINS true is the part this flag cannot fix: a row still in flight is
 * indistinguishable from one whose POST failed, because the store only learns the difference
 * when the promise settles. Both are reported as unpersisted, which is the conservative
 * direction — doubt, not a verdict.
 */
function getIsLive(): boolean {
  return provenance?.live === true;
}

/**
 * The full provenance, for a caller that needs to badge honestly.
 *
 * Returns `null` until a payload arrives. A caller MUST treat `null` as "not measured"
 * and must not coerce it to zeros — `provenance?.total ?? 0` would publish a measured zero
 * for a store nobody read, which is the exact defect this module was carrying.
 *
 * Badge rule: `live && seeded === 0`. `live && seeded > 0` means the table was genuinely
 * read but part of what came back is the demo backfill, so it is measured AND seeded —
 * which is a Demo badge, not a Live one.
 */
function getProvenance(): GovernAuditFeed | null {
  return provenance;
}

/** All audit events: locally-appended (newest first) + backend log or mock seed. */
export function useAuditEvents(): AuditEvent[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * True when the audit TABLE answered. Note this is now stricter than "the request
 * succeeded": see `getIsLive`.
 */
export function useIsAuditLive(): boolean {
  return useSyncExternalStore(subscribe, getIsLive, getIsLive);
}

/**
 * The audit feed's provenance, or `null` when nothing has been measured yet.
 *
 * Callers rendering a badge should prefer this over `useIsAuditLive()` so they can tell
 * seeded rows from recorded ones: `POST /graduation/seed` writes hundreds of dated
 * APPROVAL events, which used to come back indistinguishable from real ones.
 */
export function useAuditProvenance(): GovernAuditFeed | null {
  return useSyncExternalStore(subscribe, getProvenance, getProvenance);
}

function getUnpersistedIds(): ReadonlySet<string> {
  return unpersistedIds;
}

/**
 * The ids of on-screen events that are NOT known to be in the audit log.
 *
 * Any surface that renders the trail as evidence must consult this. A row whose id is in
 * here exists in this browser tab only: its POST is either still in flight or it failed.
 * It is NOT a recorded audit event and must not be presented as one.
 *
 * Membership is a FLOOR on doubt, not a verdict of failure: an id in this set means "this
 * store has no confirmation that the row was persisted", which includes the in-flight case.
 * Absence means the server returned a persisted record for it, or it came from the server in
 * the first place.
 */
export function useUnpersistedAuditIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getUnpersistedIds, getUnpersistedIds);
}

/**
 * Pure predicate, exported so the rule is tested once rather than re-expressed at each
 * render site. Takes the set explicitly so it has no store dependency.
 */
export function isUnpersistedAuditEvent(
  id: string,
  unpersisted: ReadonlySet<string>,
): boolean {
  return unpersisted.has(id);
}

/**
 * TEST SEAM. Resets the module's mutable state.
 *
 * This module is a module-level singleton on purpose (useSyncExternalStore needs one), which
 * makes its state leak between tests in the same file. Exported rather than reached into via
 * `as any` so the reset is explicit and typed.
 */
export function __resetAuditStoreForTests(): void {
  appended = [];
  remote = [];
  remoteLoaded = false;
  loading = false;
  provenance = null;
  setUnpersisted(new Set());
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* noop */ }
  emit();
}
