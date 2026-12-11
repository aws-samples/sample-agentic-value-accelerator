/**
 * useIncidents - Hooks for incident management, backed only by real sources
 *
 * Provides:
 * - useIncidents(filters) - List incidents from the operations store
 * - useIncidentDetail(id) - Get incident detail for drawer
 * - useIncidentMutations() - Create, update, and action mutations (optimistic, ROLLED BACK on failure)
 * - useOpsMetrics() - MTTR, MTTA, and other operational KPIs
 * - useAgentRuntimeNames() - real AgentCore runtime names for agent tagging
 * - useOwnerTags() - real owner tag values from the AI-estate tag scan
 *
 * NOTHING HERE FALLS BACK TO MOCK DATA. The header used to promise the opposite
 * ("All hooks gracefully fall back to mock data when the backend is unavailable"),
 * and `useOpsMetrics` honoured it by computing MTTR/MTTA/open counts over ten
 * hardcoded incidents. A store that is unreachable produces no measurement, not a
 * plausible one; a store that is reachable and empty produces a measured zero.
 * Those two states are distinguishable here (`isLive` / `live`) and callers must
 * keep them distinguishable on screen.
 *
 * OPTIMISTIC UPDATES ARE PROVISIONAL, NOT AUTHORITATIVE
 * -----------------------------------------------------
 * Every mutation writes the change into the caller's list before the request lands
 * so the UI does not stall. If the request then FAILS, the optimistic row is rolled
 * back and `error` is set. It used to be kept ("user can still work with it"), which
 * left an incident that existed in no store rendering in the Kanban board under the
 * list's green Live badge, until the 30s poll silently deleted it. A write that did
 * not persist has to look like a write that did not persist.
 */

import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  governOperationsApi,
  governAgentCoreApi,
  governResourceTagsApi,
  type Incident,
  type IncidentFilters,
  type IncidentSeverity,
  type IncidentStatus,
  type CreateIncidentRequest,
  type UpdateIncidentRequest,
  type AddTimelineEventRequest,
  type OperationsMetricsSummary,
  type AwsAgentRuntimeMetricsResponse,
  type AwsGovernanceResourceTagsResponse,
} from '../../../api/client';

// Re-export types for convenience
export type { Incident, IncidentFilters, IncidentSeverity, IncidentStatus };

// ============================================================================
// Removed: the ten-incident mock catalog
//
// This file used to carry RAW_MOCK_INCIDENTS (ten fully-written FSI incidents,
// complete with owners "John Smith"/"Sarah Chen", agents "trading-order-agent" and
// runbook ids "RB-TRADING-001") plus reseedIncidentDates(), which shifted their
// August-2024 timestamps forward so they would read as current.
//
// Every one of those was invented. None of the agents exists in the AgentCore fleet,
// none of the runbook ids exists in the SSM document catalog, and none of the owners
// corresponds to an owner tag on this account. They were never shown in the board or
// the table (useIncidents starts empty), but useOpsMetrics silently averaged them into
// MTTR/MTTA and counted them for "Open Incidents" and "This Month" whenever the live
// operations metrics summary was not live. Deleted outright: there is no honest use for
// a fabricated incident in a metric.
// ============================================================================

// ============================================================================
// useIncidents - List incidents with filters
// ============================================================================

export interface UseIncidentsResult {
  /** Loading state */
  loading: boolean;
  /** Error message if fetch failed */
  error: string | null;
  /** List of incidents */
  incidents: Incident[];
  /** Total count (may differ from incidents.length if paginated) */
  total: number;
  /** Whether data is from live API */
  isLive: boolean;
  /** Data source description */
  source: string;
  /** Refresh data */
  refresh: () => void;
  /** Update incidents locally (for optimistic updates) */
  setIncidents: React.Dispatch<React.SetStateAction<Incident[]>>;
}

export function useIncidents(filters?: IncidentFilters, pollIntervalMs = 30_000): UseIncidentsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Start empty: the operations incident store is real (and may be legitimately
  // empty), so we never seed with mock data that would render under a live badge.
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [total, setTotal] = useState(0);
  const [isLive, setIsLive] = useState(false);
  const [source, setSource] = useState('operations');
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let mounted = true;

    const fetchIncidents = async () => {
      // Don't show loading spinner on poll refresh
      if (refreshKey === 0) setLoading(true);

      // Adapt the component's IncidentFilters to the operations store's filter shape
      // (drop the 'all' sentinels; map affectedAgent → agentId).
      const opsFilters = filters
        ? {
            status: filters.status && filters.status !== 'all' ? filters.status : undefined,
            severity: filters.severity && filters.severity !== 'all' ? filters.severity : undefined,
            agentId: filters.affectedAgent,
          }
        : undefined;

      try {
        // Hit the REAL operations incident store (/govern/operations/incidents).
        // The store is empty-but-real, so a successful response may legitimately be
        // live + empty — that renders as an honest empty state, never mock.
        const response = await governOperationsApi.incidents(opsFilters);
        if (mounted) {
          setIncidents(response.incidents);
          setTotal(response.total);
          setIsLive(response.live);
          setSource(response.source);
          setError(null);
        }
      } catch (err) {
        if (mounted) {
          // Honest offline: the store is unreachable. Do NOT fall back to mock data
          // under a live-looking surface — surface an empty/offline state instead.
          console.warn('Failed to fetch incidents from operations store:', err);
          setIncidents([]);
          setTotal(0);
          setIsLive(false);
          setSource('offline (operations store unavailable)');
          // This used to `setError(null)`, which made an unreachable store
          // indistinguishable from a store holding zero incidents. They are opposite
          // readings: one is "no measurement", the other is a measured zero.
          setError(err instanceof Error ? err.message : 'Operations incident store unreachable');
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };

    fetchIncidents();

    // Set up polling
    const intervalId = setInterval(fetchIncidents, pollIntervalMs);
    return () => {
      mounted = false;
      clearInterval(intervalId);
    };
  }, [filters, pollIntervalMs, refreshKey]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    incidents,
    total,
    isLive,
    source,
    refresh,
    setIncidents,
  };
}

// ============================================================================
// useIncidentDetail - Get single incident detail
// ============================================================================

export interface UseIncidentDetailResult {
  /** Loading state */
  loading: boolean;
  /** Error message if fetch failed */
  error: string | null;
  /** Incident detail (null if not found or loading) */
  incident: Incident | null;
  /** Whether data is from live API */
  isLive: boolean;
  /** Refresh data */
  refresh: () => void;
}

export function useIncidentDetail(id: string | null): UseIncidentDetailResult {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [incident, setIncident] = useState<Incident | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    if (!id) {
      setIncident(null);
      setLoading(false);
      return;
    }

    let mounted = true;

    const fetchDetail = async () => {
      setLoading(true);

      try {
        const response = await governOperationsApi.incidentDetail(id);
        if (mounted) {
          setIncident(response.incident);
          setIsLive(response.live);
          setError(null);
        }
      } catch (err) {
        if (mounted) {
          // Honest failure — do not substitute a mock incident under a live surface.
          console.warn(`Failed to fetch incident ${id} from operations store:`, err);
          setIncident(null);
          setIsLive(false);
          setError(`Incident ${id} unavailable`);
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };

    fetchDetail();

    return () => { mounted = false; };
  }, [id, refreshKey]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    incident,
    isLive,
    refresh,
  };
}

// ============================================================================
// useIncidentMutations - Create, update, and action mutations
//
// OPTIMISTIC, THEN RECONCILED. Every mutation patches the caller's list before the
// request lands so the UI does not stall, and then either commits the store's
// authoritative record or UNDOES the patch. Keeping a failed write on screen was the
// worst defect in this file: see the file header.
// ============================================================================

/** What the caller lends this hook: a React setState-style updater over the list. */
type OptimisticUpdater = (updater: (incidents: Incident[]) => Incident[]) => void;

/**
 * Marker the API client puts in its rejection message when a timeline event WAS
 * written but the follow-up re-read of the incident failed. See
 * `governOperationsApi.addTimelineEvent`: "Timeline event WAS recorded on incident
 * <id>, but re-reading the incident failed".
 *
 * That rejection is NOT "nothing happened", so it is the one failure that must not
 * discard the optimistic patch — discarding it would erase an event the store is
 * holding. It still reports, with different words.
 */
const WRITE_LANDED_MARKER = 'WAS recorded';

function writeLanded(err: unknown): boolean {
  return err instanceof Error && err.message.includes(WRITE_LANDED_MARKER);
}

/**
 * Operator-facing description of a failed write.
 *
 * Says explicitly whether anything was saved, because that is the question the screen
 * was previously answering wrongly by simply leaving the change in place.
 */
function failureMessage(action: string, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  if (writeLanded(err)) {
    return `${action}: the write reached the operations store, but re-reading the incident failed, so what is on screen is unconfirmed. ${detail}`;
  }
  return `${action} failed — nothing was saved to the operations store. ${detail}`;
}

/** Replace one incident with the store's authoritative record. */
function commitIncident(
  onOptimisticUpdate: OptimisticUpdater | undefined,
  id: string,
  stored: Incident,
): void {
  onOptimisticUpdate?.(incidents => incidents.map(inc => (inc.id === id ? stored : inc)));
}

export interface UseIncidentMutationsResult {
  /** Creating incident in progress */
  creating: boolean;
  /** Updating incident in progress */
  updating: boolean;
  /**
   * Message from the last failed mutation, or null. Always says whether anything was
   * persisted. Callers MUST render this — it is the only signal that the change they
   * just watched appear on screen has been taken back off it.
   */
  error: string | null;

  /** Create a new incident. Resolves to null when the store rejected the write. */
  createIncident: (req: CreateIncidentRequest) => Promise<Incident | null>;

  /** Update an existing incident */
  updateIncident: (id: string, req: UpdateIncidentRequest) => Promise<Incident | null>;

  /** Add a timeline event (comment, action) */
  addTimelineEvent: (id: string, req: AddTimelineEventRequest) => Promise<Incident | null>;

  /** Acknowledge an incident */
  acknowledge: (id: string) => Promise<Incident | null>;

  /**
   * Escalate an incident one severity step.
   *
   * `currentSeverity` is required: severity is a real store column, so escalation
   * PATCHes it, and the caller is the only one holding the row to bump from.
   */
  escalate: (id: string, currentSeverity: IncidentSeverity) => Promise<Incident | null>;

  /** Resolve an incident */
  resolve: (id: string, resolutionNotes?: string) => Promise<Incident | null>;

  /** Record a runbook execution against an incident (records a timeline event) */
  runRunbook: (id: string, runbookId: string) => Promise<Incident | null>;

  /** Record that a postmortem is required (records a timeline event) */
  createPostmortem: (id: string) => Promise<Incident | null>;

  /** Clear error */
  clearError: () => void;
}

export function useIncidentMutations(
  /** Optional callback to update local incidents state for optimistic updates */
  onOptimisticUpdate?: OptimisticUpdater,
  /**
   * Re-read the list from the operations store. Called after EVERY failed write.
   *
   * This is the rollback, and it is deliberately not a snapshot-and-restore.
   * `onOptimisticUpdate` is a React setState updater and React does not run an updater
   * synchronously — it queues it for the next render — so a "previous row" captured
   * inside one is still uncaptured when the request comes back. Re-reading the store is
   * also the stronger guarantee: after a failed write, the only honest content on screen
   * is whatever the store actually holds.
   */
  onReconcile?: () => void,
): UseIncidentMutationsResult {
  const [creating, setCreating] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clearError = useCallback(() => setError(null), []);

  // Helper to generate optimistic timeline entry
  const createTimelineEntry = (type: 'status_change' | 'comment' | 'action', description: string, actor = 'Current User') => ({
    id: `t${Date.now()}`,
    timestamp: new Date().toISOString(),
    type,
    actor,
    description,
  });

  /** Patch one incident in the caller's list. */
  const patchIncident = useCallback((id: string, patch: (inc: Incident) => Incident) => {
    onOptimisticUpdate?.(incidents => incidents.map(inc => (inc.id === id ? patch(inc) : inc)));
  }, [onOptimisticUpdate]);

  /**
   * Undo an optimistic patch after a failed write by re-reading the store.
   *
   * Nothing is inferred about what the row used to be. The store is asked.
   */
  const rollback = useCallback((action: string, err: unknown) => {
    console.warn(`${action} failed against the operations store:`, err);
    setError(failureMessage(action, err));
    onReconcile?.();
  }, [onReconcile]);

  const createIncident = useCallback(async (req: CreateIncidentRequest): Promise<Incident | null> => {
    setCreating(true);
    setError(null);

    // Provisional id. This was `INC-2024-<counter>` — exactly the shape the operations
    // store issues — so a row that had been saved nowhere was indistinguishable from one
    // the store had accepted. PENDING-* cannot be read as a store id, and it only lives
    // long enough to be swapped for the real record or removed.
    const provisionalId = `PENDING-${Date.now().toString(36)}`;
    const now = new Date().toISOString();

    const optimisticIncident: Incident = {
      id: provisionalId,
      title: req.title,
      description: req.description,
      severity: req.severity,
      status: 'New',
      owner: req.owner,
      createdAt: now,
      updatedAt: now,
      affectedAgents: req.affectedAgents || [],
      // The operations store has no alert-linkage column: `linked_alert_id` is dropped on
      // the way out and never comes back (see IncidentCreateRequest). Seeding
      // relatedAlerts/linkedAlertId here produced a link that vanished on the next poll.
      relatedAlerts: [],
      // Nor a runbook-execution or postmortem column. Left empty rather than pre-filled.
      runbooksExecuted: [],
      timeline: [createTimelineEntry('status_change', 'Incident created')],
      communicationLog: [],
      // The tags this request is SENDING, so the optimistic row and the stored row agree.
      //
      // This was a flat `[]` when nothing could set tags. Now the Create Incident form can
      // record an EU AI Act Article 73 determination as `eu-ai-act-73:<limb>`, and the
      // store persists it (`tags` is on the backend's IncidentBase). Echoing it here means
      // the Art. 73 column does not blink empty for one poll on a row the operator just
      // classified. `?? []` keeps the old meaning when the caller sent none — and `[]` is
      // still NOT a claim that the row is not seeded; only a row that came BACK from the
      // store can answer that, and this one has not been there.
      tags: req.tags ?? [],
    };

    if (onOptimisticUpdate) {
      onOptimisticUpdate(incidents => [optimisticIncident, ...incidents]);
    }

    try {
      // camelCase CreateIncidentRequest → snake_case IncidentCreateRequest for the ops store.
      const response = await governOperationsApi.createIncident({
        title: req.title,
        description: req.description,
        severity: req.severity,
        owner: req.owner,
        affected_agents: req.affectedAgents,
        tags: req.tags,
      });
      // `success` is a `true` literal on IncidentMutationResponse — failure is a rejection,
      // never `success: false` — so reaching here means the store holds the incident.
      commitIncident(onOptimisticUpdate, provisionalId, response.incident);
      return response.incident;
    } catch (err) {
      // WAS: "Keep the optimistic update since API failed - user can still work with it",
      // returning `optimisticIncident` as though it had been created. The unsaved row then
      // rendered in the Kanban board under the incident list's green Live badge and was
      // silently deleted by the 30s poll in useIncidents. Remove it by its provisional id
      // (exact, and immediate) and then reconcile with the store.
      onOptimisticUpdate?.(incidents => incidents.filter(i => i.id !== provisionalId));
      rollback('Create incident', err);
      return null;
    } finally {
      setCreating(false);
    }
  }, [onOptimisticUpdate, rollback]);

  const updateIncident = useCallback(async (id: string, req: UpdateIncidentRequest): Promise<Incident | null> => {
    setUpdating(true);
    setError(null);

    patchIncident(id, inc => {
      const now = new Date().toISOString();
      const updates: Partial<Incident> = { ...req, updatedAt: now };
      if (req.status === 'Resolved') {
        updates.resolvedAt = now;
      }
      const newTimeline = [...inc.timeline];
      if (req.status) {
        newTimeline.push(createTimelineEntry('status_change', `Status changed to ${req.status}`));
      }
      return { ...inc, ...updates, timeline: newTimeline };
    });

    try {
      // camelCase UpdateIncidentRequest → snake_case IncidentUpdateRequest for the ops store.
      const response = await governOperationsApi.updateIncident(id, {
        status: req.status,
        severity: req.severity,
        owner: req.owner,
        resolution_notes: req.resolutionNotes,
        // Forwarded so the Art. 73 `eu-ai-act-73-reported` tag has a write path at all.
        // The backend REPLACES the whole array, so callers send existing + new; see
        // IncidentUpdateRequest.tags in api/client.ts.
        tags: req.tags,
      });
      commitIncident(onOptimisticUpdate, id, response.incident);
      return response.incident;
    } catch (err) {
      // WAS: keep the optimistic patch, return null, log to the console. The row then
      // showed a status / severity / owner the store never took, under the list's Live
      // badge, until the poll reverted it with no explanation.
      rollback('Update incident', err);
      return null;
    } finally {
      setUpdating(false);
    }
  }, [onOptimisticUpdate, patchIncident, rollback]);

  const addTimelineEvent = useCallback(async (id: string, req: AddTimelineEventRequest): Promise<Incident | null> => {
    setUpdating(true);
    setError(null);

    patchIncident(id, inc => ({
      ...inc,
      updatedAt: new Date().toISOString(),
      timeline: [...inc.timeline, createTimelineEntry(req.type, req.description, req.actor)],
    }));

    try {
      // AddTimelineEventRequest and the ops TimelineEventRequest are structurally identical.
      const response = await governOperationsApi.addTimelineEvent(id, req);
      commitIncident(onOptimisticUpdate, id, response.incident);
      return response.incident;
    } catch (err) {
      // `writeLanded` is the single exception to rolling back: the client is telling us the
      // event IS in the store and only the re-read failed. Discarding the entry there would
      // hide a real record.
      if (writeLanded(err)) {
        console.warn(`Timeline event on ${id} persisted but could not be re-read:`, err);
        setError(failureMessage('Add timeline event', err));
      } else {
        rollback('Add timeline event', err);
      }
      return null;
    } finally {
      setUpdating(false);
    }
  }, [onOptimisticUpdate, patchIncident, rollback]);

  const acknowledge = useCallback(async (id: string): Promise<Incident | null> => {
    setUpdating(true);
    setError(null);

    const now = new Date().toISOString();

    patchIncident(id, inc => ({
      ...inc,
      acknowledgedAt: now,
      updatedAt: now,
      timeline: [...inc.timeline, createTimelineEntry('action', 'Incident acknowledged')],
    }));

    try {
      // No acknowledge route on the operations store, so the real, PERSISTED effect is a
      // timeline event. `acknowledgedAt` is not a store column at all (adaptOpsIncident
      // hardcodes it to undefined), so it is merged back on top of the store's record and
      // is session-local — the 30s poll drops it. Every surface that reads it (the MTTA
      // card) is badged as unpersisted for exactly that reason.
      const response = await governOperationsApi.addTimelineEvent(id, {
        type: 'action',
        description: 'Incident acknowledged',
      });
      const merged: Incident = { ...response.incident, acknowledgedAt: now };
      commitIncident(onOptimisticUpdate, id, merged);
      return merged;
    } catch (err) {
      if (writeLanded(err)) {
        setError(failureMessage('Acknowledge incident', err));
      } else {
        rollback('Acknowledge incident', err);
      }
      return null;
    } finally {
      setUpdating(false);
    }
  }, [onOptimisticUpdate, patchIncident, rollback]);

  const escalate = useCallback(async (id: string, currentSeverity: IncidentSeverity): Promise<Incident | null> => {
    setUpdating(true);
    setError(null);

    const nextSeverity: IncidentSeverity =
      currentSeverity === 'Low' ? 'Medium' :
      currentSeverity === 'Medium' ? 'High' : 'Critical';

    const now = new Date().toISOString();
    patchIncident(id, inc => ({
      ...inc,
      severity: nextSeverity,
      updatedAt: now,
      timeline: [...inc.timeline, createTimelineEntry('status_change', `Incident escalated to ${nextSeverity}`)],
    }));

    try {
      // Escalation now PATCHes severity, which IS a real store column. It used to bump
      // severity in local state only and write a timeline event, so the escalation reverted
      // on the next 30s poll with no explanation — the same ghost-write as keeping a failed
      // create. The PATCH lands first; the timeline note is the audit trail for WHY.
      const response = await governOperationsApi.updateIncident(id, { severity: nextSeverity });
      commitIncident(onOptimisticUpdate, id, response.incident);
      try {
        const withNote = await governOperationsApi.addTimelineEvent(id, {
          type: 'action',
          description: `Incident escalated to ${nextSeverity}`,
        });
        commitIncident(onOptimisticUpdate, id, withNote.incident);
        return withNote.incident;
      } catch (noteErr) {
        // Partial success, stated as such: the severity IS persisted, the note is not.
        console.warn(`Severity of ${id} escalated, but the timeline note failed:`, noteErr);
        setError(
          `Escalate incident: severity was saved as ${nextSeverity}, but the timeline note ` +
          `could not be recorded. ${noteErr instanceof Error ? noteErr.message : String(noteErr)}`
        );
        return response.incident;
      }
    } catch (err) {
      rollback('Escalate incident', err);
      return null;
    } finally {
      setUpdating(false);
    }
  }, [onOptimisticUpdate, patchIncident, rollback]);

  const resolve = useCallback(async (id: string, resolutionNotes?: string): Promise<Incident | null> => {
    setUpdating(true);
    setError(null);

    const now = new Date().toISOString();

    patchIncident(id, inc => ({
      ...inc,
      status: 'Resolved' as IncidentStatus,
      resolvedAt: now,
      updatedAt: now,
      resolutionNotes,
      timeline: [...inc.timeline, createTimelineEntry('status_change', 'Incident resolved')],
    }));

    try {
      // Resolve maps cleanly to the ops update route (status + resolution notes), which the
      // store persists authoritatively — so overwrite local with the response.
      const response = await governOperationsApi.updateIncident(id, {
        status: 'Resolved',
        resolution_notes: resolutionNotes,
      });
      commitIncident(onOptimisticUpdate, id, response.incident);
      return response.incident;
    } catch (err) {
      // WAS: keep the optimistic patch. A Resolved card then sat in the Resolved column of a
      // board badged Live while the store still had the incident open — the single most
      // misleading state this screen could reach.
      rollback('Resolve incident', err);
      return null;
    } finally {
      setUpdating(false);
    }
  }, [onOptimisticUpdate, patchIncident, rollback]);

  const runRunbook = useCallback(async (id: string, runbookId: string): Promise<Incident | null> => {
    setUpdating(true);
    setError(null);

    // Only a timeline entry is patched in. `runbooksExecuted` is NOT a store column
    // (adaptOpsIncident hardcodes it to []), so appending to it produced a chip list that
    // disappeared on the next poll. The persisted record of a runbook run is the timeline
    // event naming the document, which the drawer already renders.
    patchIncident(id, inc => ({
      ...inc,
      updatedAt: new Date().toISOString(),
      timeline: [...inc.timeline, createTimelineEntry('action', `Executed runbook ${runbookId}`)],
    }));

    try {
      // There is no runbook-execution route: this records that an operator ran it, it does
      // not run it. SSM SendCommand / StartAutomationExecution are never called from here.
      const response = await governOperationsApi.addTimelineEvent(id, {
        type: 'action',
        description: `Executed runbook ${runbookId}`,
      });
      commitIncident(onOptimisticUpdate, id, response.incident);
      return response.incident;
    } catch (err) {
      if (writeLanded(err)) {
        setError(failureMessage('Record runbook execution', err));
      } else {
        rollback('Record runbook execution', err);
      }
      return null;
    } finally {
      setUpdating(false);
    }
  }, [onOptimisticUpdate, patchIncident, rollback]);

  const createPostmortem = useCallback(async (id: string): Promise<Incident | null> => {
    setUpdating(true);
    setError(null);

    // This used to mint `PM-2024-<random>` into `postmortemId` and render it as a document
    // reference. There is no postmortem store and no document behind any such id, and
    // `postmortemId` is not a column the operations store carries either — so the id was
    // invented, unresolvable, and erased by the next poll. Only the timeline event is real.
    patchIncident(id, inc => ({
      ...inc,
      updatedAt: new Date().toISOString(),
      timeline: [...inc.timeline, createTimelineEntry('action', 'Postmortem recorded as required')],
    }));

    try {
      const response = await governOperationsApi.addTimelineEvent(id, {
        type: 'action',
        description: 'Postmortem recorded as required',
      });
      commitIncident(onOptimisticUpdate, id, response.incident);
      return response.incident;
    } catch (err) {
      if (writeLanded(err)) {
        setError(failureMessage('Record postmortem', err));
      } else {
        rollback('Record postmortem', err);
      }
      return null;
    } finally {
      setUpdating(false);
    }
  }, [onOptimisticUpdate, patchIncident, rollback]);

  return {
    creating,
    updating,
    error,
    createIncident,
    updateIncident,
    addTimelineEvent,
    acknowledge,
    escalate,
    resolve,
    runRunbook,
    createPostmortem,
    clearError,
  };
}


// ============================================================================
// useOpsMetrics - MTTR, MTTA, and operational KPIs
// ============================================================================

export interface UseOpsMetricsResult {
  /** Loading state */
  loading: boolean;
  /** Error message if fetch failed */
  error: string | null;
  /** Operations metrics */
  metrics: {
    /** Formatted MTTR (e.g., "2.5h"). "—" when no incident has been resolved. */
    mttr: string;
    /**
     * Raw MTTR in minutes, or null when nothing has been resolved and there is
     * therefore no resolution time to average. Exposed separately from `mttr` so
     * a renderer can pick a non-success colour for the unmeasured case — `null`
     * and `0` are opposite readings and must never share a presentation.
     */
    mttrMinutes: number | null;
    /**
     * Formatted MTTA - mean time to ACKNOWLEDGE (acknowledgedAt - createdAt).
     * This is not MTTD: nothing here measures detection latency. "—" when no
     * incident has been acknowledged.
     */
    mtta: string;
    /** Raw MTTA in minutes, or null when no incident has been acknowledged. */
    mttaMinutes: number | null;
    openIncidents: number;
    bySeverity: {
      critical: number;
      high: number;
      medium: number;
      low: number;
    };
    thisMonth: number;
    postmortemsPending: number;
    /**
     * Count of resolved incidents. Needed so "0 postmortems pending" can be told
     * apart from "nothing has ever been resolved, so there is nothing to write a
     * postmortem for" — the first deserves a success colour, the second does not.
     */
    resolvedIncidents: number;
    /**
     * True when MTTR was read from the live operations metrics endpoint rather
     * than derived client-side from the incident list. Derived numbers must not
     * render under a Live badge.
     */
    mttrFromLiveSummary: boolean;
  };
  /** True when MTTR came from the live operations metrics endpoint */
  isLive: boolean;
  /** Refresh data */
  refresh: () => void;
}

function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

export function useOpsMetrics(incidents?: Incident[], pollIntervalMs = 60_000): UseOpsMetricsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [apiSummary, setApiSummary] = useState<OperationsMetricsSummary | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  // Fetch from API. This targets the registered operations router
  // (/govern/operations/metrics/summary); the old /govern/incidents/metrics
  // path had no backend route, so this hook could never be live.
  useEffect(() => {
    let mounted = true;

    const fetchMetrics = async () => {
      if (refreshKey === 0) setLoading(true);

      try {
        const response = await governOperationsApi.opsMetrics();
        if (mounted) {
          // Only adopt the API summary when it says it is live; a non-live
          // (empty store) summary would otherwise overwrite the locally
          // computed values with zeros.
          const live = Boolean(response?.live);
          setApiSummary(live ? response.summary : null);
          setIsLive(live);
          setError(null);
        }
      } catch (err) {
        if (mounted) {
          setApiSummary(null);
          setIsLive(false);
          // The counts still come from the caller's live incident list, so this is not
          // fatal — but it is why MTTR falls back to the browser-side derivation, and
          // `mttrFromLiveSummary` reports that so the card cannot claim Live.
          setError(err instanceof Error ? err.message : 'Operations metrics summary unavailable');
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };

    fetchMetrics();

    const intervalId = setInterval(fetchMetrics, pollIntervalMs);
    return () => {
      mounted = false;
      clearInterval(intervalId);
    };
  }, [pollIntervalMs, refreshKey]);

  // Compute metrics. Open counts, severity split, this-month volume and
  // postmortems have no equivalent on the operations summary endpoint, so they
  // always come from the incident list; MTTR prefers the live summary.
  const metrics = useMemo(() => {
    // `incidents ?? []`, never a mock catalog. This was `incidents || MOCK_INCIDENTS`,
    // which meant a caller that passed nothing — or passed an empty live list, since `[]`
    // is truthy but the ten mocks were reached whenever the argument was omitted — got
    // MTTR, MTTA, open counts and a severity split computed over ten invented incidents.
    // With no incidents, every count is a real 0 and every average is null.
    const incidentsToUse = incidents ?? [];
    const open = incidentsToUse.filter(i => i.status !== 'Resolved');
    const resolved = incidentsToUse.filter(i => i.status === 'Resolved');
    const thisMonth = incidentsToUse.filter(i => {
      const created = new Date(i.createdAt);
      const now = new Date();
      return created.getMonth() === now.getMonth() && created.getFullYear() === now.getFullYear();
    });

    // MTTR - mean time to resolve. Null when nothing has been resolved.
    const resolvedWithTime = resolved.filter(i => i.resolvedAt);
    const localMttrMinutes = resolvedWithTime.length > 0
      ? resolvedWithTime.reduce(
          (acc, i) => acc + (new Date(i.resolvedAt as string).getTime() - new Date(i.createdAt).getTime()) / (1000 * 60),
          0,
        ) / resolvedWithTime.length
      : null;

    // MTTA - mean time to ACKNOWLEDGE (acknowledgedAt - createdAt). This is a
    // response-latency metric, not detection latency, so it must not be labelled
    // MTTD. Null when no incident has been acknowledged.
    const acknowledgedIncidents = incidentsToUse.filter(i => i.acknowledgedAt);
    const mttaMinutes = acknowledgedIncidents.length > 0
      ? acknowledgedIncidents.reduce(
          (acc, i) => acc + (new Date(i.acknowledgedAt as string).getTime() - new Date(i.createdAt).getTime()) / (1000 * 60),
          0,
        ) / acknowledgedIncidents.length
      : null;

    // Resolved incidents with no postmortem attached. In practice that is EVERY resolved
    // incident: `postmortemId` is not a column the operations store carries
    // (adaptOpsIncident hardcodes it to undefined) and nothing mints one client-side any
    // more, so this is "resolved incidents with no postmortem system behind them", not a
    // measured backlog. The renderer has to badge it as such.
    const postmortemsPending = resolved.filter(i => !i.postmortemId).length;

    // Prefer the live operations summary for MTTR; fall back to the local
    // computation when the summary is not live.
    //
    // `apiSummary.mttr_minutes` is Optional on the backend and genuinely arrives
    // as null when no incident has been resolved in the window. That null is a
    // MEASUREMENT, not a missing value, so it is adopted as-is — coalescing to the
    // local computation here would quietly re-derive a number the live source just
    // told us does not exist.
    const mttrMinutes: number | null = apiSummary ? apiSummary.mttr_minutes : localMttrMinutes;

    return {
      mttr: mttrMinutes === null ? '—' : formatMinutes(mttrMinutes),
      mttrMinutes,
      mtta: mttaMinutes === null ? '—' : formatMinutes(mttaMinutes),
      mttaMinutes,
      resolvedIncidents: resolved.length,
      mttrFromLiveSummary: apiSummary !== null,
      openIncidents: open.length,
      bySeverity: {
        critical: open.filter(i => i.severity === 'Critical').length,
        high: open.filter(i => i.severity === 'High').length,
        medium: open.filter(i => i.severity === 'Medium').length,
        low: open.filter(i => i.severity === 'Low').length,
      },
      thisMonth: thisMonth.length,
      postmortemsPending,
    };
  }, [apiSummary, incidents]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    metrics,
    isLive,
    refresh,
  };
}

// ============================================================================
// useAgentRuntimeNames - the REAL AgentCore runtime names
//
// Replaces the ten invented agent names ('trading-order-agent' and friends) that the
// Create Incident form used to offer as "Affected Agents". Tagging an incident with an
// agent that does not exist poisons the one store on this account that can still gain
// real content, and it does it in a column an auditor would read as an inventory.
//
// Source: GET /govern/agentcore/agent-metrics — the same payload useFleetHealth reads.
// Read-only, and gated on the payload's OWN `live` flag: when the collector is not live
// there is no agent list at all, which is a different statement from "no agents".
// ============================================================================

export interface UseAgentRuntimeNamesResult {
  loading: boolean;
  /** Distinct AgentCore runtime names, alphabetical. Empty unless the payload is live. */
  names: string[];
  /** The payload's OWN live flag. */
  live: boolean;
  source: string;
  note?: string | null;
  /** Rows the collector returned, BEFORE de-duplication. Not a fleet size. */
  seriesReturned: number;
  refresh: () => void;
}

export function useAgentRuntimeNames(windowDays = 7): UseAgentRuntimeNamesResult {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsAgentRuntimeMetricsResponse | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchMetrics = async () => {
      try {
        const response = await governAgentCoreApi.agentMetrics(windowDays);
        if (!cancelled) setData(response);
      } catch (err) {
        if (!cancelled) {
          console.warn('Failed to read AgentCore runtime names:', err);
          setData(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchMetrics();
    return () => { cancelled = true; };
  }, [windowDays, refreshKey]);

  const names = useMemo(() => {
    if (!data?.live) return [];
    // De-duplicate by name. CloudWatch publishes the AgentCore runtime series under TWO
    // dimension sets (Name|Operation|Resource and ComputeType|Name|Operation|Resource);
    // both carry `Name`, so the same runtime can come back more than once and the row
    // count is not the fleet size. A Set is the honest denominator for a name list.
    const unique = new Set<string>();
    (data.by_agent ?? []).forEach(m => { if (m.runtime_name) unique.add(m.runtime_name); });
    return [...unique].sort((a, b) => a.localeCompare(b));
  }, [data]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    names,
    live: Boolean(data?.live),
    source: data?.source ?? 'agentcore-agent-metrics',
    note: data?.note ?? null,
    seriesReturned: data?.by_agent?.length ?? 0,
    refresh,
  };
}

// ============================================================================
// useOwnerTags - the REAL owner tag values on the AI estate
//
// Replaces the six invented OWNERS ('John Smith' and friends) that used to populate the
// incident Owner filter, unbadged, and the Owner field of the Create Incident form.
//
// Source: GET /api/v1/govern/governance/resource-tags, the same call useLiveKPIs makes
// for the governed denominator. The owner VALUES come from the sampled resources' tags,
// masked server-side by mask_identity. Never inferred from a resource name: a resource
// with no owner tag is reported as having no owner tag, and it stays in the denominator.
// ============================================================================

/**
 * Tag keys that count as an owner, lower-cased, whole-key match.
 *
 * Mirrors `_OWNER_KEYS` in backend/src/services/govern_resource_tags_service.py. Kept in
 * step with it deliberately: if the two drift, this list under-reports owners that the
 * backend's own `with_owner` count includes, and the two numbers stop agreeing.
 */
const OWNER_TAG_KEYS = new Set([
  'agentcore:created-by', 'created-by', 'createdby', 'created_by',
  'owner', 'owned-by', 'ownedby', 'team', 'contact', 'contact-email',
  'poc', 'maintainer',
]);

export interface UseOwnerTagsResult {
  loading: boolean;
  /** Distinct owner tag values across the SAMPLED resources, alphabetical. */
  owners: string[];
  /** Resources the tag scan sampled. The owner list is derived only from these. */
  sampled: number;
  /** AI-estate resources the scan actually found (the real denominator). */
  totalAiResources: number;
  /** Resources carrying an owner tag, over the whole scan — not just the sample. */
  withOwner: number;
  /**
   * True when fewer resources were sampled than the scan found, so `owners` is a FLOOR:
   * more owner values exist than were examined. Render it with FloorCountBadge.
   */
  truncated: boolean;
  /** The payload's OWN live flag. */
  live: boolean;
  source: string;
  note?: string | null;
  refresh: () => void;
}

export function useOwnerTags(): UseOwnerTagsResult {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsGovernanceResourceTagsResponse | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchTags = async () => {
      try {
        // 100 samples is the route's ceiling (max_samples has le=100). Asking for the
        // ceiling keeps the owner list as close to complete as the endpoint allows;
        // `truncated` below still says when it is not complete.
        const response = await governResourceTagsApi.coverage(1000, 100);
        if (!cancelled) setData(response);
      } catch (err) {
        if (!cancelled) {
          console.warn('Failed to read AI-estate owner tags:', err);
          setData(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchTags();
    return () => { cancelled = true; };
  }, [refreshKey]);

  const owners = useMemo(() => {
    if (!data?.live) return [];
    const unique = new Set<string>();
    (data.sample_resources ?? []).forEach(resource => {
      Object.entries(resource.tags ?? {}).forEach(([key, value]) => {
        if (!OWNER_TAG_KEYS.has(key.trim().toLowerCase())) return;
        const trimmed = (value ?? '').trim();
        if (trimmed) unique.add(trimmed);
      });
    });
    return [...unique].sort((a, b) => a.localeCompare(b));
  }, [data]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  const sampled = data?.sample_resources?.length ?? 0;
  const totalAiResources = data?.total_ai_resources ?? 0;

  return {
    loading,
    owners,
    sampled,
    totalAiResources,
    withOwner: data?.with_owner ?? 0,
    truncated: Boolean(data?.live) && sampled < totalAiResources,
    live: Boolean(data?.live),
    source: data?.source ?? 'governance-resource-tags',
    note: data?.note ?? null,
    refresh,
  };
}

export default {
  useIncidents,
  useIncidentDetail,
  useIncidentMutations,
  useOpsMetrics,
  useAgentRuntimeNames,
  useOwnerTags,
};
