/**
 * useFleetGovernanceFacts — the two per-agent governance facts the Agent Registry
 * renders but could not previously measure: accountable ownership, and open incidents.
 *
 * WHY THIS EXISTS SEPARATELY FROM `useAgentRegistry`
 * -------------------------------------------------
 * `useAgentRegistry` builds rows from the agent-discovery APIs (ListAgents,
 * ListAgentRuntimes). Those APIs know nothing about ownership or incidents, so its
 * mapper had to invent both: it stamps `owner: 'AWS Account'` on every live agent and
 * writes a literal `incidents: { count90d: 0, openCount: 0 }`. Each invention reads as
 * a reassuring measurement — "owned", "no incidents" — for an agent nothing had
 * actually checked.
 *
 * The fleet service DOES measure both, by joining the use-case declarations and the
 * Operations incident store. This hook reads that, so the Registry can show the real
 * numbers instead of its mapper's placeholders.
 *
 * TWO THINGS THIS HOOK WILL NOT DO
 * --------------------------------
 * 1. It will not coalesce null to 0. `ownerless: null` means the declarations were
 *    unreadable, and a missing incident entry means unmeasured. Both are distinct from
 *    a measured zero, and the whole point of reading the server is to stop publishing
 *    a zero that means "we did not look".
 * 2. It will not treat absence from the exceptions queue as "no incidents". That
 *    endpoint returns only agents needing attention and is capped by `limit`, so a name
 *    that is missing is UNKNOWN. `openIncidentsByName` therefore holds only names the
 *    server actually reported, and callers must distinguish a miss from a zero.
 */
import { useEffect, useState } from 'react';
import { governFleetApi } from '../../api/client';

/** How many queue rows to ask for. The estate is ~38 agents; this is a ceiling, not a page size. */
const QUEUE_LIMIT = 400;

export interface FleetGovernanceFacts {
  loading: boolean;
  /**
   * Agents with no named accountable owner, from the fleet summary's own join against
   * the use-case declarations (HKMA Principle A.2). Null when those declarations could
   * not be read — NOT zero.
   */
  ownerless: number | null;
  /** Total agents the summary counted, so `ownerless` can be shown as a share. Null when unread. */
  fleetTotal: number | null;
  /** True only when the summary response reported itself live. */
  ownerlessLive: boolean;
  /**
   * agent name -> open incident count, for the agents the server reported. A name that
   * is ABSENT is unmeasured, not zero; a present 0 is a measured zero. Keyed by name
   * because the fleet service's ids (`bedrock-*`, `agentcore-*`) do not match the
   * registry's (`live-<platform>-<id>`).
   */
  openIncidentsByName: Map<string, number>;
  /** True only when the exceptions response reported itself live. */
  incidentsLive: boolean;
  /**
   * Fleet-wide open incidents from the summary's own join. Null when the incident source
   * was unreadable — NOT zero. Distinct from summing `openIncidentsByName`, which only
   * covers the agents the exceptions queue returned.
   */
  openIncidentsTotal: number | null;
  /** The server's own note when it degraded, for rendering beside a missing number. */
  note: string | null;
}

export function useFleetGovernanceFacts(enabled = true): FleetGovernanceFacts {
  const [facts, setFacts] = useState<FleetGovernanceFacts>({
    loading: enabled,
    ownerless: null,
    fleetTotal: null,
    ownerlessLive: false,
    openIncidentsByName: new Map(),
    incidentsLive: false,
    openIncidentsTotal: null,
    note: null,
  });

  useEffect(() => {
    if (!enabled) {
      setFacts(f => ({ ...f, loading: false }));
      return;
    }
    let cancelled = false;
    // Independent fan-outs: one can degrade without taking the other down, which is why
    // each number carries its own `live` flag rather than sharing one.
    Promise.all([
      governFleetApi.summary().catch(() => null),
      governFleetApi.exceptions(QUEUE_LIMIT).catch(() => null),
    ]).then(([summaryRes, exceptionsRes]) => {
      if (cancelled) return;
      const byName = new Map<string, number>();
      if (exceptionsRes?.live) {
        for (const a of exceptionsRes.queue) {
          // Only a measured count goes in the map. `open_incidents: null` means the
          // incident source was unreadable for this agent, so leaving it out keeps it
          // indistinguishable from "not reported" - both are unmeasured.
          if (a.open_incidents !== null && a.open_incidents !== undefined) {
            byName.set(a.name, a.open_incidents);
          }
        }
      }
      setFacts({
        loading: false,
        ownerless: summaryRes?.live ? summaryRes.summary.ownerless : null,
        fleetTotal: summaryRes?.live ? summaryRes.summary.total : null,
        ownerlessLive: Boolean(summaryRes?.live) && summaryRes?.summary.ownerless !== null,
        openIncidentsByName: byName,
        incidentsLive: Boolean(exceptionsRes?.live),
        openIncidentsTotal: summaryRes?.live ? summaryRes.summary.open_incidents : null,
        note: summaryRes?.note ?? exceptionsRes?.note ?? null,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return facts;
}
