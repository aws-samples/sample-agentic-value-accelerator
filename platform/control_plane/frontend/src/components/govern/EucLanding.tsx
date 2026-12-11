/**
 * `/govern/euc` — Citizen Developer AI, as its own page.
 *
 * WHY THIS IS A PAGE AND NOT A TAB OF AI OPS
 * ------------------------------------------
 * It was a tab, labelled "Citizen Developer AI", in the AI Ops hub. It governs a different
 * POPULATION from everything else in that hub: employee laptops, VDI and phones running
 * Amazon Quick, Claude Cowork, Copilot and their kin — not Bedrock AgentCore runtimes. Its
 * record shape is deliberately its own (backend `models/govern_euc.py`) precisely because
 * the endpoint identity is not an EC2 instance, and its collector is a different collector.
 * Nothing on it answers an operator, an auditor or an executive question about the agent
 * fleet, so it did not belong in a hub split by who reads the FLEET.
 *
 * THE DUPLICATE-REDIRECT DEFECT THIS RESOLVES
 * -------------------------------------------
 * `/govern/euc` AND `/govern/agentic-endpoints` both used to `Navigate` to
 * `/govern/operations?tab=agentic-endpoints`. Two URLs, one destination, and the two names
 * describe two different populations — "EUC" is end-user computing (the laptop), while
 * "agentic endpoints" reads as the agent fleet's invocable AgentCore endpoints.
 *
 * I checked for a second surface before assuming one: there is none. `AgenticEndpoints.tsx`
 * is the only component either route has ever rendered, and it is unambiguously the EUC one
 * (`useEucInventory`, `sdlc_provenance`, `authoring_without_sdlc_control`). `FleetHealth` —
 * the fleet population — contains zero occurrences of the word "endpoint". So the defect is
 * not two surfaces sharing a URL; it is ONE surface carrying a second name that promises a
 * surface that does not exist.
 *
 * The resolution is therefore to collapse, not to split: `/govern/euc` is the canonical page
 * (the name that matches the population) and `/govern/agentic-endpoints` is a deprecated
 * alias that redirects to it. Pointing the alias at a fleet surface instead would have sent
 * in-the-wild links for a workforce-tooling page to a page about something else, which is a
 * worse outcome than a retired name. Inventing an "agentic endpoints" page to justify the
 * URL would have been worse still.
 *
 * `AgenticEndpoints.tsx` deliberately STAYS in `components/govern/operations/`. The badge gate
 * (`test_ops_live_badges_are_wired`) enumerates that directory with `readdirSync` and names the
 * file in `ENFORCED_AT_ZERO` — zero tolerance for a `LiveDataBadge` with no `live` prop. Moving
 * the file would drop it out of the directory scan and the enforcement would stop SILENTLY,
 * because a gate that reports on the files it finds treats an absent file as a pass. Re-homing
 * a route does not require re-homing a file, and the gate is worth more than the tidier folder.
 */

import { Suspense, lazy } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from './icons';

// Lazy, matching how the AI Ops hub mounted it: the component is ~1,500 lines and must not
// land in the entry chunk just because a route exists for it.
const AgenticEndpoints = lazy(() => import('./operations/AgenticEndpoints'));

function PageSkeleton() {
  return (
    <div className="animate-pulse space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {[...Array(4)].map((_, i) => (
          <div key={i} className="h-24 bg-slate-200 rounded-xl" />
        ))}
      </div>
      <div className="h-64 bg-slate-200 rounded-xl" />
    </div>
  );
}

export default function EucLanding() {
  return (
    <div className="min-h-[calc(100dvh-4rem)]">
      <div className="border-b border-slate-200/60 bg-white/60 backdrop-blur-sm">
        <div className="max-w-[1600px] mx-auto px-6 py-4">
          <div className="flex items-center gap-3">
            <Link to="/govern" className="text-slate-400 hover:text-slate-600 transition-colors">
              <Icon name="arrow-left" className="w-4 h-4" />
            </Link>
            <div className="flex items-center gap-2">
              {/* No <h1> here on purpose: `AgenticEndpoints` renders its own heading,
                  description AND its own data badge whenever `embedded` is false, and that
                  badge is the one that matters — EUC is the one source in this area that is
                  not live, and a page-level badge here would either hide that or duplicate
                  it. This strip supplies only the back link and the scope disambiguator.

                  A `CoreBadge` used to sit here too. It was removed on 2026-10-31: `euc`
                  is not one of the nine core modules, so `GovernLanding` lists it without
                  a Core badge while this page claimed one on the same product. See the
                  header of `CoreBadge.tsx`. */}
              <span
                className="text-[10px] text-slate-500 px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200"
                title="Workforce endpoints — laptops, VDI, phones — not Bedrock AgentCore runtimes. The agent fleet is at /govern/fleet and the operational hub is at /govern/operations."
              >
                Workforce endpoints, not the agent fleet
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-[1600px] mx-auto px-6 py-6">
        <Suspense fallback={<PageSkeleton />}>
          {/* `embedded` left false, so the component supplies its own h1, description and
              liveness badge — the standalone presentation it already implements. */}
          <AgenticEndpoints />
        </Suspense>
      </div>
    </div>
  );
}
