/**
 * useModelOnboarding — ONE network read of the model list, however many cards want it.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS, AND THE TWO RULES IT HAD TO SATISFY AT ONCE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `/govern/models/onboarding` is the canonical model list and the module's most expensive
 * read — measured 40.3s cold against a 60s client timeout. The dashboard grew from one
 * consumer of it to three on 2026-11-10 (the headline tiles, the spend join, the findings
 * card), which put two rules in direct conflict:
 *
 *   1. ONE READ. Three components each calling the API would triple the slowest call on the
 *      module's front door, and — worse — could render three different model populations on
 *      one screen. Four disjoint populations of "model" is the original defect this whole
 *      module was rebuilt to remove; three of them on one page would be that defect back.
 *
 *   2. THE LANDING FETCHES NOTHING. `test_model_sub_route_ia` pins it twice over, in a
 *      block titled "the landing is the cheapest arrival in the module": no `useState`, no
 *      `useEffect`, and not one of the 71 `govern*Api` exports reachable from the landing
 *      block. Its stated reason is that each fetching component badges its own source.
 *
 * THE FIRST ATTEMPT SATISFIED ONLY RULE 1 and the gate caught it: lifting the fetch into
 * the landing gave one read and broke both halves of rule 2. That is the gate working as
 * designed on the person who wrote it — and the fix is better than what it rejected, which
 * is the whole argument for having it.
 *
 * ── IN-FLIGHT DE-DUPLICATION, NOT A CACHE ─────────────────────────────────────────────────
 * The shared state is a PROMISE, held only while the request is open and cleared the moment
 * it settles. Components that mount in the same commit — which all three of these do, inside
 * one `<Suspense>` — await the same request. A component mounting later issues a fresh one.
 *
 * That distinction is deliberate. A result cache would hand a later reader a model list of
 * unknown age under a Live badge, and this module's rule is that a stale number is a wrong
 * number wearing a badge that says otherwise. The backend already caches with a TTL and
 * publishes `source`/`note` describing it, so the honest answer about age is the one it
 * sends; duplicating that decision here would be a second place for it to be wrong.
 *
 * ── EVERY CONSUMER STILL BADGES ITS OWN SOURCE ────────────────────────────────────────────
 * The hook returns the response untouched, `live`/`source`/`note` included, so each card
 * renders its own `LiveDataBadge` from the same provenance. Nothing is derived here and no
 * field is defaulted: a failed read yields `data: null` with `failed: true`, never an empty
 * row list, because an empty model list and an unread one are completely different claims.
 */

import { useEffect, useState } from 'react';

import { governModelOnboardingApi, type AwsModelOnboardingResponse } from '../../../api/client';

export interface ModelOnboardingRead {
  /** The response, verbatim. Null until it lands, and null forever if it failed. */
  data: AwsModelOnboardingResponse | null;
  /** In flight. NOT the same as `data === null`, which is "asked and did not answer". */
  loading: boolean;
  /** The call threw. Distinguished from a 200 that came back `live: false`. */
  failed: boolean;
}

/**
 * The open request, or null when none is.
 *
 * MODULE SCOPE IS THE POINT — it is what lets two components that know nothing about each
 * other share one call. It is cleared in a `finally`, so a rejection cannot leave a dead
 * promise pinned here for every later mount to await and re-fail against.
 */
let inFlight: Promise<AwsModelOnboardingResponse> | null = null;

function sharedRead(): Promise<AwsModelOnboardingResponse> {
  if (inFlight === null) {
    inFlight = governModelOnboardingApi.get().finally(() => { inFlight = null; });
  }
  return inFlight;
}

/**
 * TEST SEAM. Module-level state survives between tests in one file, so a gate that mounts
 * two consumers would otherwise have its second case served by the first case's promise.
 */
export function __resetModelOnboardingRead(): void {
  inFlight = null;
}

export function useModelOnboarding(): ModelOnboardingRead {
  const [data, setData] = useState<AwsModelOnboardingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    sharedRead()
      .then((d) => { if (active) { setData(d); setLoading(false); } })
      .catch(() => { if (active) { setFailed(true); setLoading(false); } });
    return () => { active = false; };
  }, []);

  return { data, loading, failed };
}
