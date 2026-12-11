/**
 * ModelRuntimeView — runtime, cost and telemetry for the model estate, on its OWN ROUTE.
 *
 * This is the surface that was `DashboardTab` inside `ModelManagement.tsx`, stacked
 * underneath the control loop on `/govern/models`. It is unchanged in content and moved in
 * two senses: into its own file, and behind its own URL (`/govern/models/runtime`), reached
 * from the two-view strip on the overview.
 *
 * WHY IT MOVED, MEASURED (by the operator in the browser at 1440px on 2026-11-04, not
 * inspected):
 *
 *   · this panel alone was **1,188px** of the overview's 4,390px scroll;
 *   · the overview fired **48 API requests on one arrival**, 36 unique, of which only 10
 *     were model-related. The two hooks this file now owns — `useGovernanceAggregator`
 *     (~18 reads, including `govern/command-center/data` at 5.3s and
 *     `govern/compliance/posture` at 5.4s) and `useGuardrailMetrics` — were mounted by the
 *     page shell for the sole purpose of filling the four Deployed Inventory tiles BELOW,
 *     so every reader of the governance question paid for them;
 *   · its own former comment already argued the case: runtime telemetry "answers a question
 *     the reader only reaches after the governance question".
 *
 * THE HOOKS ARE OWNED HERE, DELIBERATELY. They used to live in the shell and arrive as
 * props. Keeping them in the shell would have left the landing paying all ~19 reads with
 * nothing on screen that consumes them — the exact defect the route split exists to fix.
 * A hook that only one surface reads belongs to that surface.
 *
 * NOT AN AGGREGATE. Nothing here rolls several sources into one number or one badge: five
 * independent reads, five independent liveness statements, and a fourth state (`not
 * measured`) wherever a read can answer without the field. Every one of those branches was
 * a live defect on this account before 2026-11-03 and each is value- or source-gated in
 * `src/tests/test_model_dashboard_tab.test.ts`, which reads THIS file for sections 5-7.
 */

import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import type { Formatter, ValueType, NameType } from 'recharts/types/component/DefaultTooltipContent';

import {
  governCostApi, governModelsApi, governInvocationSafetyApi, governEvalsApi,
  type AwsCostModelBreakdown, type AwsModelMetricsResponse,
  type AwsInvocationSafetyResponse, type AwsEvaluationJobsResponse,
  type AwsCostAnomalies, type AwsEvaluationJob,
} from '../../../api/client';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { RegionCoverageBadge } from '../RegionCoverageBadge';
import { measuredCount } from '../governanceSourceLiveness';
import { Icon } from '../icons';
import LiveHeader from '../LiveHeader';
import LiveModelInventory from '../LiveModelInventory';
import { useGovernanceAggregator } from '../useGovernanceAggregator';
import useGuardrailMetrics from '../useGuardrailMetrics';

export interface ModelRuntimeViewProps {
  onShowComparison: () => void;
  onShowRiskCalculator: () => void;
  onShowDependencyGraph: () => void;
  onShowFrameworkExplorer: () => void;
  onShowLineageViewer: () => void;
  onNavigateToHallucination: () => void;
}

const compact = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : `${n}`;
const usd = (n: number) => `$${Math.round(n).toLocaleString()}`;

/**
 * One inventory tile's number, in three states.
 *
 * `count === null` is an em dash because the source did not answer. A measured `0` prints
 * as `0` and is NOT greyed out — greying it would make the finding look like the absence
 * of one, which is the same error as printing a 0 for an unanswered read, just quieter.
 */
function InventoryTileValue({ loading, count }: { loading: boolean; count: number | null }) {
  if (loading) return <div className="text-xl font-semibold text-slate-300">—</div>;
  if (count === null) {
    return (
      <div className="text-xl font-semibold text-slate-400" title="This source did not answer. The count is unknown, not zero.">
        —
      </div>
    );
  }
  return <div className="text-xl font-semibold text-slate-900">{count}</div>;
}

/** The sub-line, which is where a measured zero says what it means. */
function InventoryTileCaption({
  loading, count, measured, zero,
}: {
  loading: boolean; count: number | null; measured: string; zero: string;
}) {
  if (loading) return <div className="text-[10px] text-slate-500">reading…</div>;
  if (count === null) {
    return <div className="text-[10px] text-slate-400 italic">read did not answer</div>;
  }
  if (count === 0) return <div className="text-[10px] text-slate-600 font-medium">{zero}</div>;
  return <div className="text-[10px] text-slate-500">{measured}</div>;
}

export default function ModelRuntimeView({
  onShowComparison, onShowRiskCalculator, onShowDependencyGraph, onShowFrameworkExplorer,
  onShowLineageViewer, onNavigateToHallucination,
}: ModelRuntimeViewProps) {
  // ── The two platform hooks this surface, and only this surface, consumes ──
  const {
    loading: avaLoading, useCases, deployments, frontierAgents, sourceLiveness,
  } = useGovernanceAggregator();
  // Guardrail counts come from the shared hook, which prefers live Bedrock ListGuardrails
  // and falls back to the control-plane template count when Bedrock is unavailable.
  // `bedrockLive` says WHICH of those two the counts describe, and the hook documents that
  // callers MUST badge off it: "3 guardrails enforcing in production" and "3 draft rows in
  // our own table" are not the same fact. This surface rendered them identically until
  // 2026-11-03. Measured then (bedrock-guardrails+cloudwatch, 7 guardrails, live): the
  // Bedrock arm is the one answering, so the fix is latent today and the label is still
  // wrong on the fallback arm.
  const {
    totalCount: guardrailTotal, activeCount: guardrailActive, bedrockLive: guardrailsFromBedrock,
    loading: guardrailsLoading,
  } = useGuardrailMetrics();

  // THREE STATES, not two. `avaLoading ? '—' : rows.length` covers "in flight" and nothing
  // else: a REJECTED call also leaves the array empty with loading false, so a read that
  // never answered rendered as a hard measured 0. `measuredCount` returns null for both
  // "did not answer" and "in flight", and a real 0 for a source that answered empty —
  // which is what `deployments` genuinely is on this account (GET /api/v1/deployments
  // returned HTTP 200 and `[]`, measured 12:36 on 2026-11-03), and that zero is a FINDING
  // that must keep its ink.
  const liveInventory = useMemo(() => ({
    deployments: measuredCount(sourceLiveness.sources.deployments, deployments),
    activeDeployments: measuredCount(
      sourceLiveness.sources.deployments,
      deployments.filter(d => d.status === 'deployed' || d.status === 'delivered'),
    ),
    useCases: measuredCount(sourceLiveness.sources.useCases, useCases),
    productionUseCases: measuredCount(
      sourceLiveness.sources.useCases,
      useCases.filter(uc => uc.status === 'Production'),
    ),
    agents: measuredCount(sourceLiveness.sources.frontierAgents, frontierAgents),
    // The guardrail counts come from a DIFFERENT hook with its own loading state, so
    // gating them on `avaLoading` was wrong in the familiar direction: `totalCount` is
    // derived from arrays that start empty, so with the aggregator resolved and the
    // guardrail read still in flight the tile printed a hard 0.
    guardrails: guardrailsLoading ? null : guardrailTotal,
    activeGuardrails: guardrailsLoading ? null : guardrailActive,
    guardrailsFromBedrock,
    guardrailsLoading,
  }), [deployments, useCases, guardrailTotal, guardrailActive, guardrailsFromBedrock,
    guardrailsLoading, frontierAgents, sourceLiveness]);

  // A measured zero still counts as having live data — the point of the three-state read
  // above is that "answered, and the estate is empty" is a measurement. `?? 0` would be
  // wrong here in the other direction, so each term tests for a non-null count explicitly.
  const hasLiveData = !avaLoading && (
    liveInventory.deployments !== null || liveInventory.useCases !== null
    || liveInventory.agents !== null
    || (liveInventory.guardrails !== null && liveInventory.guardrails > 0)
  );

  // Live AWS data
  const [liveRuntime, setLiveRuntime] = useState<AwsModelMetricsResponse | null>(null);
  const [liveCost, setLiveCost] = useState<AwsCostModelBreakdown | null>(null);
  const [liveInvSafety, setLiveInvSafety] = useState<AwsInvocationSafetyResponse | null>(null);
  const [liveEvals, setLiveEvals] = useState<AwsEvaluationJobsResponse | null>(null);
  const [liveAnomalies, setLiveAnomalies] = useState<AwsCostAnomalies | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    Promise.allSettled([
      governModelsApi.runtimeMetrics(7),
      governCostApi.byModel(3),
      governInvocationSafetyApi.telemetry(7),
      governEvalsApi.jobs(50),
      governCostApi.anomalies(30),
    ]).then(([runtime, cost, safety, evals, anomalies]) => {
      if (cancelled) return;
      if (runtime.status === 'fulfilled') setLiveRuntime(runtime.value);
      if (cost.status === 'fulfilled') setLiveCost(cost.value);
      if (safety.status === 'fulfilled') setLiveInvSafety(safety.value);
      if (evals.status === 'fulfilled') setLiveEvals(evals.value);
      if (anomalies.status === 'fulfilled') setLiveAnomalies(anomalies.value);
      setLoading(false);
    });

    return () => { cancelled = true; };
  }, []);

  // Compute live metrics
  const runtimeInvocations = liveRuntime?.live ? liveRuntime.total_invocations : null;
  const runtimeErrors = liveRuntime?.live ? liveRuntime.fleet_error_rate_pct : null;
  const runtimeLatency = liveRuntime?.live ? liveRuntime.avg_latency_ms : null;
  const totalCost = liveCost?.live ? liveCost.total : null;
  const interventions = liveInvSafety?.live ? liveInvSafety.guardrail_intervened : null;
  const interventionRate = liveInvSafety?.live ? liveInvSafety.intervention_rate_pct : null;
  const evalJobs = liveEvals?.live ? liveEvals.completed : null;
  const evalRunning = liveEvals?.live ? liveEvals.in_progress : null;

  // The days that actually carried an intervention datapoint. `trend.length` counts days
  // the Logs Insights query returned a ROW for, which it does for every day with calls
  // whether or not `stopReason` was present — so it is a count of days, not of
  // measurements, and an all-null series has a non-zero length. A measured 0 is kept:
  // a day of calls that tripped no guardrail is a real zero and belongs on the chart.
  const interventionTrend = useMemo(
    () => (liveInvSafety?.trend ?? []).filter(
      p => p.guardrail_intervened !== null && p.guardrail_intervened !== undefined,
    ),
    [liveInvSafety],
  );

  // AwsCostModelBreakdown reports a period window (start/end) rather than a month count — derive it.
  const costWindowMonths = liveCost?.live
    ? Math.max(1, Math.round((new Date(liveCost.period_end).getTime() - new Date(liveCost.period_start).getTime()) / (1000 * 60 * 60 * 24 * 30)))
    : null;

  const anyLive = liveRuntime?.live || liveCost?.live || liveInvSafety?.live || liveEvals?.live;

  return (
    <div className="space-y-6">
      {/* Live Deployed Inventory - AVA data (what's running now) */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
        <div className="flex items-center gap-2 mb-3">
          {hasLiveData ? (
            <>
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              <span className="text-sm font-semibold text-slate-900">Deployed Inventory</span>
              <LiveDataBadge detail="Live deployed inventory from the AVA platform" />
            </>
          ) : (
            <>
              {/* Three arms. `hasLiveData` already excludes the loading case (it is
                  `!avaLoading && ...`), so this branch covers both "still reading" and
                  "answered with nothing" — and those must not look alike. The pending arm
                  gets the shared PendingDataBadge rather than a bare "loading..." so it
                  uses the same vocabulary as the rest of Govern.

                  `hasLiveData` now counts a MEASURED ZERO as live data, so reaching this
                  arm with loading false means no source answered at all — not that the
                  estate is empty. The old wording ("no live deployments detected") claimed
                  the second from evidence for the first. */}
              <span className={`w-2 h-2 rounded-full bg-slate-300 ${avaLoading ? 'animate-pulse' : ''}`} />
              <span className="text-sm font-semibold text-slate-900">Deployed Inventory</span>
              {avaLoading
                ? <PendingDataBadge api="AVA platform aggregator (deployments, use cases, agents, guardrails)" />
                : <span className="text-[10px] text-slate-400">no source answered — inventory unknown, not empty</span>}
            </>
          )}
          <span className="ml-auto text-[10px] text-slate-400">What's running now from Plan/Build/Secure</span>
        </div>
        {/* THE TILES ARE THREE-STATE, and the three states have to stay apart.
            History: every tile read `[].length` off the aggregator, which is `0` before the
            aggregator resolves, so all four rendered a hard 0 under a header that said
            "loading...". That was fixed with an `avaLoading` guard, which covers IN FLIGHT
            but not DID NOT ANSWER — a rejected call also leaves the array empty with
            loading false. `measuredCount` closes that: `null` for either, a real number
            otherwise.
            And the third state is the one worth having: a MEASURED ZERO keeps its ink.
            `GET /api/v1/deployments` answers HTTP 200 with `[]` on this account (measured
            12:36 on 2026-11-03), so DEPLOYMENTS 0 is a finding — nothing is deployed — and
            it is labelled as one rather than softened into a blank. */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Link to="/applications" className="bg-slate-50 rounded-lg p-3 border border-slate-100 hover:border-emerald-300 transition-colors">
            <div className="text-[10px] text-slate-400 uppercase tracking-wide">Deployments</div>
            <InventoryTileValue loading={avaLoading} count={liveInventory.deployments} />
            <InventoryTileCaption
              loading={avaLoading}
              count={liveInventory.deployments}
              measured={liveInventory.activeDeployments !== null
                ? `${liveInventory.activeDeployments} active`
                : 'active count not measured'}
              zero="none deployed — a measured finding"
            />
          </Link>
          <Link to="/aaas/aws-agents" className="bg-slate-50 rounded-lg p-3 border border-slate-100 hover:border-emerald-300 transition-colors">
            <div className="text-[10px] text-slate-400 uppercase tracking-wide">Agents</div>
            <InventoryTileValue loading={avaLoading} count={liveInventory.agents} />
            <InventoryTileCaption
              loading={avaLoading}
              count={liveInventory.agents}
              measured="frontier catalog"
              zero="none in the catalog — a measured finding"
            />
          </Link>
          <Link to="/use-cases" className="bg-slate-50 rounded-lg p-3 border border-slate-100 hover:border-emerald-300 transition-colors">
            <div className="text-[10px] text-slate-400 uppercase tracking-wide">Use Cases</div>
            <InventoryTileValue loading={avaLoading} count={liveInventory.useCases} />
            <InventoryTileCaption
              loading={avaLoading}
              count={liveInventory.useCases}
              measured={liveInventory.productionUseCases !== null
                ? `${liveInventory.productionUseCases} in production`
                : 'production count not measured'}
              zero="none registered — a measured finding"
            />
          </Link>
          {/* The hook's own contract: relabel when the counts are control-plane TEMPLATE
              rows rather than deployed Bedrock guardrails. "3 enforcing in production" and
              "3 drafts in our table" must not render identically.
              The label waits for the read: `bedrockLive` starts false, so relabelling
              before it settles asserts "templates" about a read that has not answered. */}
          <Link to="/secure/guardrails" className="bg-slate-50 rounded-lg p-3 border border-slate-100 hover:border-emerald-300 transition-colors">
            <div className="text-[10px] text-slate-400 uppercase tracking-wide">
              {liveInventory.guardrailsLoading || liveInventory.guardrailsFromBedrock
                ? 'Guardrails'
                : 'Guardrail templates'}
            </div>
            <InventoryTileValue
              loading={liveInventory.guardrailsLoading}
              count={liveInventory.guardrails}
            />
            <InventoryTileCaption
              loading={liveInventory.guardrailsLoading}
              count={liveInventory.guardrails}
              measured={liveInventory.guardrailsFromBedrock
                ? `${liveInventory.activeGuardrails} active in Bedrock`
                : 'control-plane rows, not deployed guardrails'}
              zero={liveInventory.guardrailsFromBedrock
                ? 'none deployed — a measured finding'
                : 'no control-plane rows'}
            />
          </Link>
        </div>
      </div>

      {/* ANALYSIS TOOLS — ONE PRIMARY, FOUR SECONDARY.
          Before this it was five same-sized buttons in five different pastel colours
          (indigo / amber / violet / emerald / purple) on a three-stop gradient card, which
          read as a leftover toolbar. The colours carried no meaning — they did not encode
          risk, liveness or category, and the SAME five tools appear again on the
          Operate > Analysis Tools sub-tab in the SAME five arbitrary colours, so the
          palette could not even be a per-tool identity.
          Colour is now spent on the one thing worth spending it on: the primary action.
          The other four are plain, equal, and still one click away. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <div className="flex items-center gap-2 mr-auto">
            <Icon name="chart-bar" className="w-4 h-4 text-slate-400" />
            <div>
              <div className="text-sm font-semibold text-slate-900">Analysis tools</div>
              <div className="text-[11px] text-slate-500">
                Interactive models, not measurements of this account. Full descriptions on
                the Operate tab.
              </div>
            </div>
          </div>
          <button
            onClick={onShowComparison}
            className="flex items-center gap-2 px-3 py-2 bg-blue-600 text-white rounded-lg text-xs font-medium hover:bg-blue-700 transition-colors"
          >
            <Icon name="scale" className="w-4 h-4" />
            Compare models
          </button>
          <div className="flex items-center gap-1">
            {([
              { label: 'Risk calculator', icon: 'calculator', onClick: onShowRiskCalculator },
              { label: 'Dependencies', icon: 'link', onClick: onShowDependencyGraph },
              { label: 'MRM frameworks', icon: 'document-check', onClick: onShowFrameworkExplorer },
              { label: 'Lineage', icon: 'arrows-right-left', onClick: onShowLineageViewer },
            ] as const).map(t => (
              <button
                key={t.label}
                onClick={t.onClick}
                className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors"
              >
                <Icon name={t.icon} className="w-4 h-4 text-slate-400" />
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Combined Live from AWS - All AWS data in one section */}
      <div className="rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/50 via-white to-white p-4 shadow-sm">
        <LiveHeader
          live={anyLive || false}
          label="Live · from your AWS account"
          caption="Bedrock catalog · CloudWatch runtime · Cost Explorer · Guardrail telemetry · Evaluations"
          autoRefresh
        />

        {/* Executive KPIs */}
        {loading ? (
          <div className="h-24 flex items-center justify-center text-sm text-slate-400">Loading live metrics...</div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Invocations</span>
                {liveRuntime?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
                {/* On the card, not the section header: the header spans five different
                    sources, so a region badge up there could not say which total it
                    describes. Here it sits on exactly the number it covers. */}
                {liveRuntime?.live && (
                  <RegionCoverageBadge regions={liveRuntime.regions} noun="Invocation totals" />
                )}
              </div>
              <div className="text-2xl font-bold tabular-nums text-slate-900">
                {runtimeInvocations !== null ? compact(runtimeInvocations) : '—'}
              </div>
              <div className="text-[11px] text-slate-400">
                {liveRuntime?.live ? `${liveRuntime.window_days}d · ${liveRuntime.by_model.length} models` : 'CloudWatch unavailable'}
              </div>
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Error Rate</span>
                {liveRuntime?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
              </div>
              <div className={`text-2xl font-bold tabular-nums ${runtimeErrors !== null && runtimeErrors > 2 ? 'text-rose-600' : 'text-emerald-600'}`}>
                {runtimeErrors !== null ? `${runtimeErrors}%` : '—'}
              </div>
              {/* `(runtimeLatency || 0)` lived here and printed "avg latency 0.0s" from an
                  unmeasured latency — and on latency, zero is the most flattering value
                  the field can take. Two ways it arrives:
                    · the wire sends null. `AwsModelMetricsResponse.avg_latency_ms` is
                      DECLARED `number`, which is why `tsc` never saw this; the four error
                      fields on the same interface were `number` while the wire sent null
                      too, and that type lie crashed the Operations tab in November.
                    · the backend's own fallback. `_merge_runtime_metrics` in
                      govern_models.py:287 ends `... if fleet_lat_inv > 0 else 0.0`, and
                      only a region with BOTH invocations and a latency > 0 increments
                      `fleet_lat_inv`. So a measured fleet latency is always > 0 by
                      construction and an exact 0 is the not-measured sentinel.
                  Measured 12:38 on 2026-11-03: avg_latency_ms = 1853.1, so this renders
                  "avg latency 1.9s" today. The guard is for the window where it does not. */}
              <div className="text-[11px] text-slate-400">
                {!liveRuntime?.live
                  ? 'CloudWatch unavailable'
                  : runtimeLatency === null || runtimeLatency === undefined || runtimeLatency === 0
                    ? 'latency not measured'
                    : `avg latency ${(runtimeLatency / 1000).toFixed(1)}s`}
              </div>
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Interventions</span>
                {liveInvSafety?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
              </div>
              <div className={`text-2xl font-bold tabular-nums ${
                interventionRate !== null && interventionRate >= 5 ? 'text-rose-600'
                : interventionRate !== null && interventionRate >= 1 ? 'text-amber-600'
                : 'text-slate-900'
              }`}>
                {interventions !== null ? compact(interventions) : '—'}
              </div>
              {/* THIS RENDERED THE LITERAL STRING "null% intervention rate" — verified by
                  curling the endpoint at 12:42 on 2026-11-03, where
                  `/api/v1/govern/invocation-safety/telemetry` answers `live: true` with
                  `intervention_rate_pct: null`, because `stopReason` lives in the
                  invocation output body and this log group has content delivery off. The
                  field's own doc comment in client.ts says it "must NEVER be rendered as
                  0% from a null"; interpolating the null instead printed the word. */}
              <div className="text-[11px] text-slate-400">
                {!liveInvSafety?.live
                  ? 'Guardrail telemetry unavailable'
                  : interventionRate !== null && interventionRate !== undefined
                    ? `${interventionRate}% intervention rate`
                    : 'intervention rate not measured'}
              </div>
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Model Cost</span>
                {liveCost?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
              </div>
              <div className="text-2xl font-bold tabular-nums text-slate-900">
                {totalCost !== null ? usd(totalCost) : '—'}
              </div>
              <div className="text-[11px] text-slate-400">
                {liveCost?.live ? `${costWindowMonths}mo · ${liveCost.by_model.length} models` : 'Cost Explorer unavailable'}
              </div>
            </div>
          </div>
        )}

        {/* Eval Jobs Summary */}
        {liveEvals?.live && (
          <div className="mb-4 px-3 py-2 bg-white/60 rounded-lg flex items-center gap-4 text-xs">
            <span className="text-slate-500">Bedrock Evaluations:</span>
            <span className="font-medium text-emerald-600">{evalJobs} completed</span>
            {evalRunning !== null && evalRunning > 0 && (
              <span className="font-medium text-blue-600">{evalRunning} running</span>
            )}
            {liveEvals.failed > 0 && (
              <span className="font-medium text-rose-600">{liveEvals.failed} failed</span>
            )}
          </div>
        )}

        {/* Live Model Inventory Table - embedded within the AWS section */}
        <LiveModelInventory />

        {/* MRM Indicators Section */}
        <div className="mt-4 pt-4 border-t border-slate-200/60">
          <div className="flex items-center gap-2 mb-3">
            <span className="text-sm font-semibold text-slate-900">Model Risk Indicators</span>
            <span className="text-[10px] text-slate-400">Drift detection, eval results, anomalies, hallucination</span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
            {/* INTERVENTION TREND — A CHART OF AN ALL-NULL SERIES IS NOT AN EMPTY CHART.
                `trend.length > 0` was the only test, and it is satisfied by a series whose
                every point is `guardrail_intervened: null`. Measured 12:42 on 2026-11-03:
                all EIGHT points were null while `trend.length` was 8, so this card drew an
                axis, a green live dot and a caption reading "7d trend · null% intervention
                rate" over a chart with nothing in it — which reads as a measured flat zero,
                the most reassuring thing a guardrail trend can say. Recharts draws no area
                for null points, so the lie was in the frame, not the data.
                `measuredPoints` is the real predicate, and the backend already wrote the
                reason the series is empty, so that is what shows instead of a chart. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-medium text-slate-700">Intervention Trend</span>
                {interventionTrend.length > 0 && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
              </div>
              {interventionTrend.length > 0 ? (
                <>
                  <ResponsiveContainer width="100%" height={80}>
                    <AreaChart data={interventionTrend.slice(-7)} margin={{ top: 5, right: 5, bottom: 5, left: 5 }}>
                      <defs>
                        <linearGradient id="errorGradient" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#f43f5e" stopOpacity={0.3} />
                          <stop offset="95%" stopColor="#f43f5e" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <XAxis dataKey="date" hide />
                      <YAxis hide domain={[0, 'auto']} />
                      <Tooltip
                        contentStyle={{ fontSize: 10, padding: '4px 8px' }}
                        formatter={((v: number) => [`${v} interventions`, '']) as Formatter<ValueType, NameType>}
                        labelFormatter={(d) => new Date(d).toLocaleDateString()}
                      />
                      <Area type="monotone" dataKey="guardrail_intervened" stroke="#f43f5e" fill="url(#errorGradient)" strokeWidth={2} />
                    </AreaChart>
                  </ResponsiveContainer>
                  <div className="text-[10px] text-slate-500 mt-1">
                    {interventionTrend.length} day(s) measured of {liveInvSafety?.window_days ?? '—'}
                    {interventionRate !== null && interventionRate !== undefined
                      ? ` · ${interventionRate}% intervention rate`
                      : ' · rate not measured'}
                  </div>
                </>
              ) : (
                <div className="h-[80px] flex flex-col items-center justify-center text-center px-1">
                  <span className="text-xs text-slate-500 italic">Interventions not measured</span>
                  <span className="text-[10px] text-slate-400 mt-0.5 leading-snug">
                    {liveInvSafety?.content_bodies_logged === false
                      ? 'stopReason lives in the invocation output body and content delivery is off, so interventions are unknown rather than zero.'
                      : liveInvSafety?.live
                        ? 'No day in the window carried an intervention datapoint. Unknown, not zero.'
                        : 'Guardrail telemetry did not answer.'}
                  </span>
                </div>
              )}
            </div>

            {/* Recent Eval Results */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-medium text-slate-700">Recent Evaluations</span>
                {liveEvals?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
              </div>
              {liveEvals?.jobs && liveEvals.jobs.length > 0 ? (
                <div className="space-y-2">
                  {liveEvals.jobs.slice(0, 4).map((job: AwsEvaluationJob, i: number) => (
                    <div key={i} className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-600 truncate max-w-[140px]" title={job.name}>{job.name}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-medium ${
                        job.status === 'Completed' ? 'bg-emerald-100 text-emerald-700' :
                        job.status === 'InProgress' ? 'bg-blue-100 text-blue-700' :
                        job.status === 'Failed' ? 'bg-rose-100 text-rose-700' :
                        'bg-slate-100 text-slate-600'
                      }`}>
                        {job.status}
                      </span>
                    </div>
                  ))}
                  {liveEvals.jobs.length > 4 && (
                    <div className="text-[10px] text-slate-400">+{liveEvals.jobs.length - 4} more</div>
                  )}
                </div>
              ) : (
                /* "No evaluation jobs found" asserted a measurement from an absent read:
                   `liveEvals?.jobs` is also undefined when the call rejected, and the two
                   rendered identically. Found-none is a finding; not-having-looked is not. */
                <div className="h-[80px] flex flex-col items-center justify-center text-center px-1">
                  {liveEvals?.live ? (
                    <>
                      <span className="text-xs text-slate-600 font-medium">No evaluation jobs</span>
                      <span className="text-[10px] text-slate-400 mt-0.5">Measured: the account has run none.</span>
                    </>
                  ) : (
                    <>
                      <span className="text-xs text-slate-500 italic">Evaluations not measured</span>
                      <span className="text-[10px] text-slate-400 mt-0.5">The read did not answer, so this is unknown rather than none.</span>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Cost Anomalies */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-medium text-slate-700">Cost Anomalies</span>
                {liveAnomalies?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
              </div>
              {liveAnomalies?.anomalies && liveAnomalies.anomalies.length > 0 ? (
                <div className="space-y-2">
                  {liveAnomalies.anomalies.slice(0, 3).map((anomaly, i) => (
                    <div key={i} className="flex items-center justify-between text-[11px]">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full ${anomaly.score > 0.8 ? 'bg-rose-500' : anomaly.score > 0.5 ? 'bg-amber-500' : 'bg-slate-400'}`} />
                        <span className="text-slate-600 truncate max-w-[100px]">{anomaly.service || 'Unknown'}</span>
                      </div>
                      <span className="font-medium text-rose-600">+${Math.round(anomaly.impact).toLocaleString()}</span>
                    </div>
                  ))}
                  <div className="text-[10px] text-slate-500 mt-1">
                    {liveAnomalies.count} anomalies detected (30d)
                  </div>
                </div>
              ) : (
                /* THE FLATTERING ARM OF A FAILED READ, and it was live here: `?.anomalies`
                   is undefined when the Cost Explorer call rejects, which landed on a
                   GREEN "No anomalies / Cost patterns normal". An unread anomaly detector
                   is not an all-clear. (Measured 12:43 on 2026-11-03 the read answers with
                   16 anomalies, so this arm is the degraded path, not the normal one.) */
                <div className="h-[80px] flex flex-col items-center justify-center text-center px-1">
                  {liveAnomalies?.live ? (
                    <>
                      <span className="text-emerald-600 text-sm font-medium">No anomalies</span>
                      <span className="text-[10px] text-slate-400">Measured over 30 days.</span>
                    </>
                  ) : (
                    <>
                      <span className="text-sm text-slate-500 italic">Not measured</span>
                      <span className="text-[10px] text-slate-400 mt-0.5 leading-snug">
                        Cost Explorer did not answer. Unknown, not an all-clear.
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Hallucination Detection */}
            <div
              onClick={onNavigateToHallucination}
              className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 cursor-pointer hover:border-amber-300 transition-colors"
            >
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-slate-700">Hallucination Detection</span>
                  <MockDataBadge integration="Hallucination detection: SageMaker Model Monitor / grounding evals" />
                </div>
                <Icon name="arrow-right" className="w-3.5 h-3.5 text-slate-400" />
              </div>
              {/* RESOLUTION FIRST, because the old form of this comment led with its
                  all-caps diagnosis and was read on 2026-11-11 as live state: an agent
                  auditing this module reported the emerald as still shipping and briefed
                  a fix for it, having read nothing but the sentence below.

                  WHAT RENDERS NOW — the three statuses are slate. The status slot is the
                  house dashed-slate "illustrative" pill, each row says "Enabled (seeded)"
                  in `text-slate-500`, and the card states on screen that neither row is a
                  measurement. Pinned by section 9 of `test_model_dashboard_tab.test.ts`,
                  which also pins that the card KEEPS its MockDataBadge and its navigation:
                  the capability is real and un-built, so deleting the card would hide the
                  gap rather than disclose it. That gate is conditional on the card reading
                  nothing — wire a grounding read and it is the test to re-point, not to
                  delete.

                  WHAT IT WAS — THREE SEEDED STATUSES IN MEASURED-LOOKING GREEN, inside a
                  section headed "Live · from your AWS account". The card carried a
                  MockDataBadge, so the provenance was disclosed — but an emerald "Active"
                  pill and two emerald "Enabled" rows are the visual vocabulary this module
                  uses for things it measured, and no read backed any of the three. Nothing
                  was deleted: the same three statements read as the illustration they
                  are. */}
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <Icon name="shield-check" className="w-4 h-4 text-amber-500" />
                  <span className="text-sm font-semibold text-slate-700">Grounding Check</span>
                </div>
                <span className="text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-500 rounded font-medium border border-dashed border-slate-300">
                  illustrative
                </span>
              </div>
              <div className="space-y-1.5 text-[11px]">
                <div className="flex justify-between">
                  <span className="text-slate-500">Faithfulness eval</span>
                  <span className="text-slate-500">Enabled (seeded)</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Citation verification</span>
                  <span className="text-slate-500">Enabled (seeded)</span>
                </div>
              </div>
              <div className="text-[10px] text-slate-400 mt-2">
                No grounding read exists yet, so neither row is a measurement. Click to
                configure detection &amp; mitigation.
              </div>
            </div>
          </div>

          {/* Model-level drift indicators */}
          {liveRuntime?.by_model && liveRuntime.by_model.length > 0 && (
            <div className="mt-4 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-medium text-slate-700">Model Health Summary</span>
                <span className="text-[10px] text-slate-400">Error rates by model</span>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-2">
                {liveRuntime.by_model.slice(0, 6).map((m, i) => {
                  const shortName = m.model_id.replace(/^[a-z]+\./, '').replace(/-v\d.*$/, '').split('-').slice(0, 2).join('-');
                  // THE MOST FLATTERING FORM OF THIS BUG, and it was live here: with
                  // `error_rate_pct` now nullable, `null < 2` is TRUE in JavaScript, so
                  // every model whose error series was never measured rendered EMERALD
                  // "healthy" with a literal "null%" beside it. Unmeasured is a FOURTH
                  // state and gets a neutral treatment -- green here would assert a
                  // clean model on the strength of a metric that does not exist in this
                  // account's AWS/Bedrock namespace.
                  const measured = m.error_rate_pct !== null;
                  const isHealthy = measured && m.error_rate_pct! < 2;
                  const isWarning = measured && m.error_rate_pct! >= 2 && m.error_rate_pct! < 5;
                  return (
                    <div key={i} className={`p-2 rounded-lg border ${!measured ? 'bg-slate-50 border-slate-200' : isHealthy ? 'bg-emerald-50 border-emerald-200' : isWarning ? 'bg-amber-50 border-amber-200' : 'bg-rose-50 border-rose-200'}`}>
                      <div className="text-[10px] text-slate-600 truncate" title={m.model_id}>{shortName}</div>
                      <div className={`text-sm font-bold ${!measured ? 'text-slate-400 italic' : isHealthy ? 'text-emerald-600' : isWarning ? 'text-amber-600' : 'text-rose-600'}`}>
                        {measured ? `${m.error_rate_pct}%` : 'not measured'}
                      </div>
                      <div className="text-[9px] text-slate-400">{compact(m.invocations)} calls</div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
