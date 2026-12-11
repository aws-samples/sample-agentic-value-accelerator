/**
 * useCacheWarming - opportunistically pre-fetches shared Govern data so later
 * Govern routes read warm backend caches instead of cold AWS.
 *
 * It runs ONCE PER SESSION, starts after a short delay, and issues at most two
 * requests at a time. Every one of those three properties is load-bearing: this
 * hook used to fire fifteen requests in parallel on every entry into the Govern
 * module, and in that shape it was a denial of service against the backend it was
 * trying to help. See the two blocks below for the measurements.
 *
 * It also seeds DataSourceContext from the data-sources probe sweep. That seeding
 * is a head start, not a source of truth: every consumer reports its own fetch
 * status through `useDataSource`, so the badges populate from the pages' own reads
 * whether or not this hook ever ran. The deliberate consequence of the
 * once-per-session gate is that a trip out of the Govern module and back gets a
 * fresh (empty) provider that this hook will NOT re-seed. That is the right trade:
 * re-seeding it cost four full warm sets and a 230-request pile-up on the measured
 * demo path, to pre-populate badges the pages fill in themselves.
 */
import { useEffect } from 'react';
import {
  governCostApi,
  governPostureApi,
  governModelsApi,
  governGuardrailsApi,
  governAgentCoreApi,
  governRiskPostureApi,
  governEvalsApi,
  governTrailApi,
  governDataSourcesApi,
  governSecurityApi,
  deploymentsApi,
} from '../../api/client';
import { useDataSources } from './DataSourceContext';

/* ──────────────────────────── Session gating ────────────────────────────────
 *
 * MODULE-LEVEL, deliberately: not a `useRef`, and not `sessionStorage`.
 *
 * The `useRef` this replaces held across Govern-to-Govern navigation - App.tsx
 * renders a `<GovernWrapper>` at the same position for every Govern route, so
 * React keeps the same instance and the ref keeps its value. It was destroyed the
 * moment the user left the Govern module, which is a routine demo action, and the
 * next Govern route then re-ran the whole warm set from scratch.
 *
 * Measured 2026-10-22 on a cold backend, walking the path a demo actually walks -
 * /govern/data, /secure, /govern/compliance, /, /govern/fleet, /secure/guardrails,
 * /govern/risk - the old hook issued the full warm set FOUR times, at 4.2s, 18.5s,
 * 37.0s and 54.5s: 232 /api/v1 requests with a peak of 230 in flight. The same
 * path with the gate below: one warm run, 174 requests, peak 170.
 *
 * The `sessionStorage` stamp could not stop that, for a reason worth keeping in
 * view: it was written AFTER the calls resolved - `setItem` was the last line of
 * `warmCache` - and cold that is ~90s later, so every re-entry inside the cold
 * window found no stamp and started again. The phase below is set BEFORE the first
 * request leaves, which is the half of the fix that the storage choice does not
 * cover.
 *
 * `sessionStorage` is also wrong in the other direction: it outlives a page load,
 * so F5 - the user's explicit "re-read everything" gesture - would be declined.
 * The 2-minute TTL that used to wrap it was an attempt to soften exactly that, and
 * it reintroduced the full warm set every 2 minutes mid-session.
 *
 * A module-level variable has precisely the right lifetime. It is created once per
 * JS realm, so it is shared by every component instance and every route - including
 * across a trip out of the Govern module and back - and discarded on a real page
 * load, so a refresh genuinely refreshes.
 */
type WarmPhase = 'idle' | 'scheduled' | 'running' | 'done';
let warmPhase: WarmPhase = 'idle';

/* ──────────────────────── Concurrency and scheduling ────────────────────────
 *
 * WARM_CONCURRENCY = 2, chosen against three separate ceilings:
 *
 *  - The browser allows 6 connections per host for HTTP/1.1, and the warmer shares
 *    that pool with the page. The warmer is opportunistic and the page's own
 *    fetches are not, so the warmer should hold at most a third of it. At 15-wide
 *    it contended for the whole pool against the very reads the user is waiting
 *    on. (Measured at the request layer, not the socket: peak in-flight /api/v1
 *    requests on a cold /govern/data was 45, of which 15 were this hook.)
 *  - The backend is a single uvicorn process and most Govern handlers are
 *    `async def` wrapping synchronous boto3, so each in-flight request can hold
 *    the event loop. Measured 2026-10-22: GET /govern/data-sources/status alone
 *    (it fans out to 12 boto3 threads internally) pushed /ping from 24ms to over
 *    8s for ~50s, and ONE 25-second visit to /govern/operations left /ping
 *    unusable for ~100 SECONDS afterwards. More frontend concurrency multiplies
 *    that, it does not divide it.
 *  - Reported from a separate audit of this backend, consistent with the above:
 *    `xargs -P 14` produced 213 immediate connection refusals.
 *
 * WARM_START_DELAY_MS lets the route that mounted this hook issue its own
 * critical fetches first and claim the sockets. The warmer is for the NEXT route.
 *
 * WARM_ISSUE_BUDGET_MS bounds how long the warmer keeps STARTING new calls. The
 * measured serial cold cost of the list below is ~106s, so ~53s is the arithmetic
 * floor at concurrency 2 and 60s covers it - but note that is a DERIVED figure,
 * not an observed one: on a genuinely cold backend the page's own fan-out
 * saturates the process and the warmer was observed getting only its first one or
 * two calls away inside the window. The budget earns its keep in the other
 * direction, bounding a pathological backend (wrong region, throttling) that would
 * otherwise leave the warmer issuing calls minutes after the demo moved on. Calls
 * already in flight are left to finish - aborting one would discard backend work
 * that is about to populate the cache, which is the opposite of warming.
 */
const WARM_CONCURRENCY = 2;
const WARM_START_DELAY_MS = 1500;
const WARM_ISSUE_BUDGET_MS = 60_000;

type Settled = PromiseSettledResult<unknown>;
type WarmTask = { key: string; run: () => Promise<unknown> };
type UpdateSource = ReturnType<typeof useDataSources>['updateSource'];

/**
 * The warm set, ordered CHEAPEST-FIRST by measured cold latency, with
 * `data-sources/status` LAST.
 *
 * The ordering is not cosmetic. Measured cold against the governed region on
 * 2026-10-22, serially:
 *
 *   deployments 0.2s · security-hub 0.9s · guardrails/telemetry 0.9s ·
 *   models/catalog 1.2s · trail/ai-callers 1.5s · agentcore/agents 2.6s ·
 *   cost/summary 3.6s · models/runtime-metrics 5.5s · config-compliance 6.7s ·
 *   cost/by-model 8.7s · evals/jobs 9.4s · cost/budgets 10.4s ·
 *   agentcore/agent-metrics 20.0s · security/posture 31.9s
 *
 *   data-sources/status: 58.9s when called FIRST, 2.3s when called LAST.
 *
 * That last line is the point. `data-sources/status` is a fan-out over the same
 * per-source probe caches these endpoints fill, so running it after them turns a
 * 58.9s call into a 2.3s one. It also keeps it away from the shared axios
 * client's 60s timeout, which 58.9s sits one bad day away from tripping.
 *
 * Cheapest-first matters for the same reason in miniature: under the issue
 * budget, the cheap calls buy the most warming per second, and ordering by cost
 * means the calls most likely to be skipped are the ones a page view could never
 * have waited for anyway.
 */
function warmTasks(): WarmTask[] {
  return [
    { key: 'deployments', run: () => deploymentsApi.list() },
    { key: 'securityHub', run: () => governRiskPostureApi.securityHub(50) },
    { key: 'guardrails', run: () => governGuardrailsApi.telemetry() },
    { key: 'catalog', run: () => governModelsApi.catalog() },
    { key: 'trail', run: () => governTrailApi.aiCallers() },
    { key: 'agents', run: () => governAgentCoreApi.agents() },
    { key: 'cost', run: () => governCostApi.summary(6, false) },
    { key: 'metrics', run: () => governModelsApi.runtimeMetrics(7) },
    { key: 'config', run: () => governPostureApi.configCompliance() },
    { key: 'costByModel', run: () => governCostApi.byModel(3) },
    { key: 'evals', run: () => governEvalsApi.jobs(50) },
    { key: 'budgets', run: () => governCostApi.budgets() },
    { key: 'agentMetrics', run: () => governAgentCoreApi.agentMetrics(7) },
    { key: 'securityPosture', run: () => governSecurityApi.posture() },
    // LAST on purpose. See the note above: 58.9s first, 2.3s last.
    { key: 'dataSources', run: () => governDataSourcesApi.status() },
  ];
}

/**
 * Run `tasks` at most `limit` at a time, starting no new task past `deadline`.
 *
 * Returns a key-keyed map rather than a positional array: a 15-element
 * destructure that has to stay aligned with a 15-element call list is a standing
 * invitation to read the wrong response, and the previous version of this file
 * had exactly that shape.
 *
 * A task the budget skipped is simply ABSENT from the map, which is distinct
 * from present-and-rejected. Callers must treat absent as "not known", never as
 * "not live" - the only thing read off these results is a positive `live` flag,
 * so absence degrades to "no update", which is correct.
 */
async function runBounded(
  tasks: WarmTask[],
  limit: number,
  deadline: number,
): Promise<Record<string, Settled>> {
  const out: Record<string, Settled> = {};
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      if (Date.now() >= deadline) continue;
      try {
        out[task.key] = { status: 'fulfilled', value: await task.run() };
      } catch (reason) {
        out[task.key] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, () => worker()),
  );
  return out;
}

/** True only for a settled response that positively reported `live`. */
function isLive(r: Settled | undefined): boolean {
  return (
    r?.status === 'fulfilled' &&
    !!(r.value as { live?: boolean } | null | undefined)?.live
  );
}

const PROBE_SOURCE_IDS: Record<string, string> = {
  bedrock_models: 'aws-bedrock',
  bedrock_agents: 'aws-bedrock',
  cost_explorer: 'aws-cost-explorer',
  aws_config: 'aws-config',
  cloudwatch_metrics: 'aws-cloudwatch',
  agentcore_posture: 'aws-agentcore',
  security_services: 'aws-security-hub',
  cloudtrail: 'aws-cloudtrail',
};

/** Sources that a single endpoint's `live` flag vouches for, as a fallback. */
const FALLBACK_SOURCE_IDS: Record<string, string> = {
  cost: 'aws-cost-explorer',
  config: 'aws-config',
  securityHub: 'aws-security-hub',
  securityPosture: 'aws-security-hub',
  catalog: 'aws-bedrock',
  metrics: 'aws-cloudwatch',
  guardrails: 'aws-bedrock',
  agentMetrics: 'aws-agentcore',
  agents: 'aws-agentcore',
  evals: 'aws-bedrock',
  trail: 'aws-cloudtrail',
};

async function warmCache(updateSource: UpdateSource): Promise<void> {
  const results = await runBounded(
    warmTasks(),
    WARM_CONCURRENCY,
    Date.now() + WARM_ISSUE_BUDGET_MS,
  );
  const now = Date.now();

  // Primary: the probe sweep, which reports every source in one response.
  const ds = results.dataSources;
  if (ds?.status === 'fulfilled') {
    const value = ds.value as
      | { summary?: unknown; sources?: Record<string, unknown> }
      | null
      | undefined;
    if (value?.summary && value.sources) {
      Object.entries(value.sources).forEach(([key, info]) => {
        if (!(info as { live?: boolean }).live) return;
        const sourceId = PROBE_SOURCE_IDS[key];
        if (sourceId) updateSource(sourceId, { status: 'live', lastFetch: now });
      });
    }
  }

  // Fallback: individual endpoints that reported live. Runs regardless of the
  // sweep, because the sweep is last and may have been skipped by the budget.
  Object.entries(FALLBACK_SOURCE_IDS).forEach(([key, sourceId]) => {
    if (isLive(results[key])) {
      updateSource(sourceId, { status: 'live', lastFetch: now });
    }
  });
}

export function useCacheWarming() {
  const { updateSource } = useDataSources();

  useEffect(() => {
    if (warmPhase !== 'idle') return;
    warmPhase = 'scheduled';

    const timer = window.setTimeout(() => {
      warmPhase = 'running';
      void warmCache(updateSource).finally(() => {
        warmPhase = 'done';
      });
    }, WARM_START_DELAY_MS);

    return () => {
      // Only a run that has not STARTED may be cancelled, and cancelling re-arms
      // the gate so the next Govern route schedules it afresh. Once 'running' the
      // phase is left alone: clearing it here is how a second barrage would get
      // launched. The consequence is deliberate - a user navigating faster than
      // WARM_START_DELAY_MS keeps deferring the warmer, which is the right call,
      // because active navigation is exactly when the pages need the sockets.
      if (warmPhase === 'scheduled') {
        window.clearTimeout(timer);
        warmPhase = 'idle';
      }
    };
  }, [updateSource]);
}

export default useCacheWarming;
