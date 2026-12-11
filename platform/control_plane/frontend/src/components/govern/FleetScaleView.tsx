/**
 * FleetScaleView — "Fleet at Scale" governance view for 10,000+ agents.
 *
 * Additive to the existing Agent Registry: the original per-agent table is
 * unchanged and remains the default. This view demonstrates the management-by-
 * exception pattern needed at fleet scale — summary-first hero, segment risk
 * heatmap, and a bounded exception queue — without ever rendering 10k rows.
 *
 * Supports two data modes:
 * - useRealData=false (default): synthetic fleet for scale demos/testing
 * - useRealData=true: real agent registry data via useFleetScale hook
 */
import { useCallback, useMemo, useState } from 'react';
import {
  generateFleet, summarize, segmentBy, exceptionQueue, inventoryBy, riskTier,
  NOT_DETERMINED, type ScaleAgent,
} from './fleetScaleData';
import { useFleetScale, useFleetScaleServer } from './useFleetScale';
import { AGENT_SCOPE_META, type AgentScopeLevel } from './autonomyLadder';
import StatCard from './StatCard';
import { rowButtonProps } from './a11y';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import { RegionCoverageBadge } from './RegionCoverageBadge';

const card = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm';

const FLEET_SIZES = [100, 1000, 10000, 50000];

const govMeta = {
  compliant:     { label: 'Compliant',      text: 'text-emerald-700', dot: '#10b981' },
  review_needed: { label: 'Review Needed',  text: 'text-amber-700',   dot: '#f59e0b' },
  blocked:       { label: 'Blocked',        text: 'text-rose-700',    dot: '#e11d48' },
  unknown:       { label: 'Unknown',        text: 'text-slate-500',   dot: '#94a3b8' },
} as const;

const riskMeta = {
  critical: { label: 'Critical', text: 'text-rose-700',    bg: 'bg-rose-100' },
  high:     { label: 'High',     text: 'text-orange-700',  bg: 'bg-orange-100' },
  medium:   { label: 'Medium',   text: 'text-amber-700',   bg: 'bg-amber-100' },
  low:      { label: 'Low',      text: 'text-emerald-700', bg: 'bg-emerald-100' },
} as const;

// Heatmap cell color by % compliant (higher = greener).
function cellColor(pct: number): string {
  if (pct >= 90) return '#10b981';
  if (pct >= 75) return '#84cc16';
  if (pct >= 60) return '#f59e0b';
  if (pct >= 40) return '#f97316';
  return '#ef4444';
}

const fmt = (n: number) => n.toLocaleString();

/**
 * The caption under "Not in Inventory" — the denominator and the caveats.
 *
 * EXPORTED AND PURE ON PURPOSE. It was an inline nested ternary in the JSX, which is why
 * its denominator was wrong for as long as it was: nothing could assert on it without
 * rendering the whole view.
 *
 * THE DENOMINATOR IS `inventoryMeasured`, NOT `total`. It used to read
 * `of ${total} · untagged`, which contradicted the backend's own field text — that says
 * these counts are FLOORS over `inventory_measured`. `total` includes the agents whose
 * tags nobody could read, so dividing by it silently asserts that every agent was looked
 * at. On the reference estate the two are equal (38 and 38, 0 unreadable), which is
 * exactly why the wrong denominator was invisible: it only starts lying once a tag read
 * fails, and then it understates the share.
 *
 * The "broken ref" finding is suppressed when the registry read that produces it did not
 * happen. Measured on the backend: with the Tier 1 prioritization table unreadable,
 * `danglingUseCaseRefs` goes 0 → 30 while every one of those 30 agents is correctly
 * tagged, so this caption would have announced "30 broken ref" under a danger variant
 * from a failed read.
 *
 * Every test here is `> 0` / `=== false`, never a truthiness check: `0` is a MEASURED
 * zero on these fields and must render as the plain "untagged" caption, not as a caveat.
 */
export function inventorySubLabel(s: {
  inInventory: number;
  danglingUseCaseRefs: number;
  inventoryUnreadable: number;
  inventoryMeasured: number;
  useCaseResolutionMeasured: boolean;
}): string {
  // The registry was unreadable AND there are tagged agents whose binding it would have
  // resolved. Checked before the dangling branch, because on that path
  // `danglingUseCaseRefs` holds those same agents and is not a finding.
  if (!s.useCaseResolutionMeasured && s.inInventory + s.danglingUseCaseRefs > 0) {
    return `of ${fmt(s.inventoryMeasured)} measured · use-case registry unreadable`;
  }
  if (s.danglingUseCaseRefs > 0) {
    return `shadow AI · ${fmt(s.danglingUseCaseRefs)} broken ref`;
  }
  if (s.inventoryUnreadable > 0) {
    return `of ${fmt(s.inventoryMeasured)} measured · ${fmt(s.inventoryUnreadable)} unreadable`;
  }
  return `of ${fmt(s.inventoryMeasured)} · untagged`;
}

/**
 * An em dash for an unmeasured count, never a 0.
 *
 * Every KPI below used to read its value straight off a non-nullable summary. Now that
 * the server can say "this attribute has no AWS source on this estate", a `?? 0` in any
 * of these would be worse than the original bug: it would render a confident 0 — "no
 * unprotected agents", "no prod full-agency exposure", "0 open incidents" — from an
 * absence of evidence.
 */
const fmtOpt = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n.toLocaleString());

/**
 * A percentage over a denominator that may itself be unmeasured.
 *
 * Returns null when the share cannot be computed, so the caller renders an em dash rather
 * than a 0% that reads as a measured floor.
 */
const pctOpt = (numerator: number | null | undefined, denominator: number): string => {
  if (numerator === null || numerator === undefined || denominator <= 0) return '—';
  return `${Math.round((numerator / denominator) * 100)}%`;
};

interface FleetScaleViewProps {
  variant?: 'fleet' | 'registry';
  useRealData?: boolean;
}

/**
 * variant controls the lens:
 *  - 'fleet'    (operations): leads with the exception/attention queue.
 *  - 'registry' (inventory):  adds a model/provider inventory breakdown and
 *                             frames the queue as a coverage/gap list.
 * useRealData:
 *  - false (default): synthetic fleet for scale demos
 *  - true: real agent registry data
 */
export default function FleetScaleView({ variant = 'fleet', useRealData = false }: FleetScaleViewProps) {
  const isRegistry = variant === 'registry';
  const [syntheticSize, setSyntheticSize] = useState(10000);
  const [groupBy, setGroupBy] = useState<'businessUnit' | 'provider' | 'environment'>('businessUnit');
  const [filterBU, setFilterBU] = useState<string | null>(null);

  const realData = useFleetScale();
  // Purpose-built server-side rollups (built for 10k+ agents). Each block is gated
  // on its response `.live`; anything not live falls back to client-side aggregation.
  const server = useFleetScaleServer({ enabled: useRealData, groupBy, filterKey: filterBU });

  const syntheticFleet = useMemo(() => generateFleet(syntheticSize), [syntheticSize]);
  const syntheticSummary = useMemo(() => summarize(syntheticFleet), [syntheticFleet]);

  const isLive = useRealData && (server.live || realData.source !== 'demo');
  // Honesty gate: whenever this view badges itself Live, every client-side rollup on
  // the page (heatmap, % compliant, queue, inventory) must come from the live-only
  // fleet. The registry blends demo agents into `fleet` as a reference set, and
  // blending them into a live-badged rollup misreports the real fleet — the KPI strip
  // is already server/live-only, so the two would also disagree.
  const fleet = !useRealData ? syntheticFleet : (isLive ? realData.liveFleet : realData.fleet);
  const summary = !useRealData
    ? syntheticSummary
    : (server.summary ?? (isLive ? realData.liveSummary : realData.summary));

  // Denominators for the scope- and policy-derived KPIs. These are the counts of agents
  // the attribute was actually MEASURED for, which is the only honest denominator for a
  // coverage percentage: dividing by `total` turns 38 unanswered questions into a
  // reassuring 0%.
  const scopeDeclared = summary.total - summary.scopeNotDetermined;
  const policyMeasured = summary.total - summary.policyUnmeasured;

  const keyOf = useCallback(
    (a: ScaleAgent) => (groupBy === 'businessUnit' ? a.businessUnit : groupBy === 'provider' ? a.provider : a.environment),
    [groupBy],
  );
  const clientSegments = useMemo(() => segmentBy(fleet, keyOf), [fleet, keyOf]);

  // THE SERVER'S SEGMENTS, WHEN IT HAS ANY.
  //
  // This was `const segments = clientSegments` unconditionally, so the heatmap grouped
  // and coloured by per-agent values the registry mapper INVENTS for AWS-discovered
  // agents (scopeLevel 3, owner 'AWS Account', guardrailId undefined, openCount 0) while
  // `/govern/fleet/segments` was on the wire, mapped by `toClientSegments`, and read
  // nowhere in `src/`. Measured: the server reports 7 real business-unit segments and a
  // scope distribution of {2:20, 3:10, not_determined:8}, and `FleetScaleView` already
  // renders that same distribution in its own Autonomy Scope panel — so one card stack
  // published two contradictory scope distributions under one Live badge, one of them a
  // constant.
  const segmentsAreServerSide = useRealData && server.segments !== null;
  const segments = segmentsAreServerSide ? server.segments! : clientSegments;

  // Heatmap: segment (rows) × scope level (cols), cell = % compliant.
  //
  // THE PER-SCOPE CELLS ARE CLIENT-ONLY BY CONSTRUCTION. `/govern/fleet/segments`
  // publishes no scope breakdown per segment, so the columns can only come from
  // per-agent data — and `toScaleAgent` now reports `scopeLevel: null` for every
  // mapper-built row, because no AWS API publishes an autonomy scope. That is why the
  // grid legitimately goes empty on the live arm: the breakdown is not measurable from
  // this substrate, and an empty grid is the honest rendering of that. It is NOT badged
  // Live (see the card header).
  const scopeHeatmap = useMemo(() => {
    return segments.map(seg => {
      const segAgents = fleet.filter(a => (keyOf(a) ?? NOT_DETERMINED) === seg.key);
      const cols = ([1, 2, 3, 4] as AgentScopeLevel[]).map(scope => {
        const inCell = segAgents.filter(a => a.scopeLevel === scope);
        const determined = inCell.filter(a => a.governanceStatus !== 'unknown');
        const compliant = inCell.filter(a => a.governanceStatus === 'compliant').length;
        // null, NOT 100. An empty cell used to score a perfect 100% and paint emerald —
        // the most reassuring possible colour for a cell containing no agents at all —
        // and a cell of undeterminable agents scored 0% and painted red. Both are
        // verdicts on nothing. The denominator is the DETERMINED agents in the cell, the
        // same denominator `segmentPctCompliant` and the backend both use.
        const pct = determined.length ? Math.round((compliant / determined.length) * 100) : null;
        return { scope, count: inCell.length, determined: determined.length, pct };
      });
      return { key: seg.key, cols };
    });
  }, [segments, fleet, keyOf]);

  const clientQueue = useMemo(() => {
    const pool = filterBU ? fleet.filter(a => a.businessUnit === filterBU) : fleet;
    return exceptionQueue(pool, 100);
  }, [fleet, filterBU]);
  const queue = useRealData && server.queue ? server.queue : clientQueue;

  // Registry lens: inventory breakdowns ("what exists").
  const clientByModel = useMemo(() => (isRegistry ? inventoryBy(fleet, a => a.model) : []), [isRegistry, fleet]);
  const clientByProvider = useMemo(() => (isRegistry ? inventoryBy(fleet, a => a.provider) : []), [isRegistry, fleet]);
  const byModel = useRealData && server.byModel ? server.byModel : clientByModel;
  const byProvider = useRealData && server.byProvider ? server.byProvider : clientByProvider;

  if (useRealData && (realData.loading || server.loading)) {
    return (
      <div className="flex items-center justify-center py-12 text-slate-500">
        <span className="animate-pulse">Loading fleet data...</span>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header + scale selector or live indicator */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">{isRegistry ? 'Registry at Scale' : 'Fleet at Scale'}</h2>
            {useRealData ? (
              isLive ? (
                /* Live means live: the registry's demo agents are excluded from every
                   rollup on this page (see `fleet`/`summary` above), so the badge can
                   stand alone without a "includes demo agents" disclosure. */
                <LiveDataBadge source={server.live ? 'Fleet Aggregator' : 'Agent Registry'} />
              ) : (
                <MockDataBadge integration="Demo agent registry data" />
              )
            ) : (
              <MockDataBadge integration="Synthetic fleet data for scale demonstration" />
            )}
            {/* Region coverage describes the SERVER rollup's fan-out, so it only
                belongs here when the server rollup is what `summary` is built from.
                Over a client-side fallback it would claim coverage for numbers the
                fan-out never produced. */}
            {useRealData && server.summary && (
              <RegionCoverageBadge regions={server.regions} noun="Agent counts" />
            )}
          </div>
          <p className="text-[11px] text-slate-500">
            {isRegistry
              ? `Inventory at scale — what's deployed across ${fmt(summary.total)} agents by model, provider, and autonomy, with governance coverage. Summary-first, never a per-agent table.`
              : `Management-by-exception view for large agent fleets. Summary-first: rollups + a bounded attention queue, never a ${fmt(summary.total)}-row table.`}
          </p>
        </div>
        {!useRealData && (
          <label className="flex items-center gap-2 text-xs text-slate-600">
            Simulated fleet size
            <select
              value={syntheticSize}
              onChange={e => { setSyntheticSize(parseInt(e.target.value, 10)); setFilterBU(null); }}
              className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
            >
              {FLEET_SIZES.map(n => <option key={n} value={n}>{fmt(n)} agents</option>)}
            </select>
          </label>
        )}
        {useRealData && (
          <button
            onClick={() => { realData.refresh(); server.refresh(); }}
            className="px-3 py-1.5 text-xs text-blue-600 hover:text-blue-700 hover:bg-blue-50 rounded-lg transition-colors"
          >
            Refresh
          </button>
        )}
      </div>

      {/* KPI strip — inventory lens (registry) vs risk/ops lens (fleet) */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {isRegistry ? (
          <>
            <StatCard label="Registered Agents" value={fmt(summary.total)} />
            <StatCard label="Models in Use" value={fmt(byModel.length)} sub="distinct" />
            <StatCard label="Providers" value={fmt(byProvider.length)} variant="info" />
            {/* Scope-derived KPIs are a share of the agents whose scope was DECLARED, not
                of the fleet. With no declared scope anywhere, `(scope[3]+scope[4])/total`
                is 0% — which asserts "no agent runs at L3+", a reassuring claim nobody
                measured. `total - scope[1]` was worse still: it reported the ENTIRE fleet
                as tool-using, because no agent was counted in L1. */}
            <StatCard
              label="At L3+ Autonomy"
              value={pctOpt(scopeDeclared > 0 ? summary.scope[3] + summary.scope[4] : null, scopeDeclared)}
              sub={scopeDeclared > 0 ? `of ${fmt(scopeDeclared)} with declared scope` : 'no scope declared'}
            />
            <StatCard
              label="Policy Coverage"
              value={pctOpt(policyMeasured > 0 && summary.unprotected !== null ? policyMeasured - summary.unprotected : null, policyMeasured)}
              variant={summary.unprotected ? 'warning' : policyMeasured > 0 ? 'success' : undefined}
              sub={policyMeasured > 0 ? `of ${fmt(policyMeasured)} readable` : 'policy state unreadable'}
            />
            <StatCard
              label="Tool-Using Agents"
              value={scopeDeclared > 0 ? fmt(scopeDeclared - summary.scope[1]) : '—'}
              sub={scopeDeclared > 0 ? 'L2+ (non-static)' : 'no scope declared'}
            />
            {/* THE UNDETERMINED BUCKET APPEARED NOWHERE ON THIS LENS. The fleet lens has
                a % Compliant tile whose sub-label publishes the assessed denominator;
                the registry lens had neither, so a reader of the inventory view could
                not tell that most of the fleet carries no governance verdict at all.
                Same derivation, same denominator, same em-dash-not-zero rule. */}
            <StatCard
              label="% Compliant"
              value={summary.pctCompliant === null ? '—' : `${summary.pctCompliant}%`}
              variant={
                summary.pctCompliant === null ? undefined
                  : summary.pctCompliant >= 80 ? 'success'
                  : summary.pctCompliant >= 60 ? 'warning' : 'danger'
              }
              sub={
                summary.pctCompliant === null
                  ? `0 of ${fmt(summary.total)} assessed`
                  : summary.governance.unknown > 0
                    ? `of ${fmt(summary.total - summary.governance.unknown)} assessed · ${fmt(summary.governance.unknown)} undetermined`
                    : 'of the registry'
              }
            />
          </>
        ) : (
          <>
            <StatCard label="Total Agents" value={fmt(summary.total)} />
            {/* % Compliant is a share of the DETERMINED agents, and the sub-label says so.
                Over the fleet it would read as a fleet-wide pass rate, which is a
                different claim when most agents are undeterminable. */}
            <StatCard
              label="% Compliant"
              value={summary.pctCompliant === null ? '—' : `${summary.pctCompliant}%`}
              variant={
                summary.pctCompliant === null ? undefined
                  : summary.pctCompliant >= 80 ? 'success'
                  : summary.pctCompliant >= 60 ? 'warning' : 'danger'
              }
              sub={
                summary.governance.unknown > 0
                  ? `of ${fmt(summary.total - summary.governance.unknown)} assessed · ${fmt(summary.governance.unknown)} undetermined`
                  : 'of the fleet'
              }
            />
            <StatCard label="Needs Attention" value={fmt(summary.needsAttention)} variant="warning" sub={`${summary.total > 0 ? Math.round((summary.needsAttention / summary.total) * 100) : 0}% of fleet`} />
            <StatCard label="Blocked" value={fmt(summary.governance.blocked)} variant="danger" />
            <StatCard
              label="Prod · Full Agency"
              value={fmtOpt(summary.prodFullAgency)}
              variant="info"
              sub={summary.prodFullAgency === null ? 'environment and scope unmeasured' : 'highest blast radius'}
            />
            {/* Two HKMA ART obligations, measured rather than asserted. A.3 requires an
                inventory of approved use cases with outside use restricted, so an agent
                carrying no `ava:use-case-id` tag IS the shadow-A.I. finding — and it is
                detectable from AWS alone, without consulting AVA. A.2 requires a named
                accountable owner per deployed use case. Both replace an Open Incidents
                tile that reported null because this service joins no incident source. */}
            {/* THE DENOMINATOR IS `inventoryMeasured`, NOT `total`.
                `of ${total} · untagged` contradicted the backend's own field text, which
                says these counts are FLOORS over `inventory_measured` — `total` includes
                the agents whose tags nobody could read, so dividing by it silently
                asserts that every agent was looked at. On the reference estate the two
                are equal (38 and 38, 0 unreadable) which is exactly why the wrong
                denominator was invisible: it only starts lying when a tag read fails.

                `fmt`, not `fmtOpt`, on the value: `not_in_inventory` is a non-nullable
                `int` on the server and a genuine measured count, so an em-dash path here
                would be the defect, not the fix.

                The "broken ref" sub-label is suppressed when the registry read that
                produces it did not happen. Measured on the backend: with the Tier 1
                prioritization table unreadable, `danglingUseCaseRefs` goes 0 → 30 while
                every one of those 30 agents is correctly tagged — this tile would have
                rendered "30 broken ref" in a danger variant from a failed read. */}
            <StatCard
              label="Not in Inventory"
              value={fmt(summary.notInInventory)}
              variant={summary.notInInventory > 0 ? 'danger' : 'success'}
              sub={inventorySubLabel(summary)}
            />
            <StatCard
              label="Ownerless"
              value={fmtOpt(summary.ownerless)}
              variant={summary.ownerless === null ? undefined : summary.ownerless > 0 ? 'warning' : 'success'}
              sub={summary.ownerless === null ? 'declarations unreadable' : 'no named accountable owner'}
            />
          </>
        )}
      </div>

      {/* THE METHOD, where the number is. Two Govern surfaces publish an in-inventory
          count over the same estate and they differ: this one and the AI-inventory gate.
          Both are measured; they use different readers, and the gate's own note states
          the same reconciliation from its side. Printing the method next to the counts is
          what stops a viewer reading the gap as one screen being wrong. Rendered only on
          the server path, because the synthetic fleet reads no tags and its
          `inventoryMethod` is deliberately the empty string. */}
      {useRealData && summary.inventoryMethod !== '' && (
        <p className="text-[11px] leading-relaxed text-slate-500">
          <span className="font-semibold text-slate-600">Inventory method · </span>
          {summary.inventoryMethod}
        </p>
      )}

      {/* Registry lens: inventory breakdown leads (what's deployed) */}
      {isRegistry && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {([['Agents by Model', byModel], ['Agents by Provider', byProvider]] as const).map(([title, rows]) => (
            <div key={title} className={card}>
              <h3 className="text-sm font-semibold text-slate-900 mb-3 flex items-center gap-1.5">
                {title}
                {/* Gated on server.byModel so the badge never sits over the client-derived
                    breakdown, which has nothing to do with the inventory fan-out. */}
                {useRealData && server.byModel && (
                  <RegionCoverageBadge regions={server.inventoryRegions} noun="This breakdown" />
                )}
              </h3>
              <div className="space-y-1.5">
                {rows.map(r => (
                  <div key={r.key} className="flex items-center gap-2 text-[11px]">
                    <span className="w-36 truncate text-slate-600">{r.key}</span>
                    <div className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                      <div className="h-full rounded-full bg-blue-500" style={{ width: `${r.pctOfFleet}%` }} />
                    </div>
                    <span className="w-16 text-right tabular-nums text-slate-600">{fmt(r.count)}</span>
                    <span className="w-10 text-right text-slate-400">{r.pctOfFleet}%</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Distributions — fleet lens leads with governance/risk; registry shows scope + governance only */}
      <div className={`grid grid-cols-1 ${isRegistry ? 'lg:grid-cols-2' : 'lg:grid-cols-3'} gap-4`}>
        {/* Governance posture.

            ALL FOUR BUCKETS. It mapped only three, so on the reference estate the bars
            summed to 71% of the track with nothing on the card explaining the shortfall —
            the two sibling cards (Risk Distribution, Autonomy Scope) both render their
            own not-determined bucket, and this one did not. `unknown` is NOT a violation
            count and is deliberately styled slate rather than as a fourth severity: it
            is the absence of an assessment. */}
        <div className={card}>
          <h3 className="text-sm font-semibold text-slate-900 mb-3">Governance Posture</h3>
          <div className="space-y-2">
            {(['compliant', 'review_needed', 'blocked', 'unknown'] as const).map(g => {
              const n = summary.governance[g];
              const pct = summary.total > 0 ? Math.round((n / summary.total) * 100) : 0;
              return (
                <div key={g}>
                  <div className="flex items-center justify-between text-[11px] mb-0.5">
                    <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full" style={{ background: govMeta[g].dot }} />{govMeta[g].label}</span>
                    <span className={`font-semibold ${govMeta[g].text}`}>{fmt(n)} · {pct}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, background: govMeta[g].dot }} />
                  </div>
                </div>
              );
            })}
          </div>
          {summary.governance.unknown > 0 && (
            <p
              className="mt-2.5 pt-2.5 border-t border-slate-100 text-[10px] text-slate-500"
              title="Governance compliance requires a measured guardrail attachment, a measured open-incident count, a use-case tag that resolved against the registered inventory, and a named accountable owner. Where any of those is unmeasured no verdict is published."
            >
              <span className="font-semibold tabular-nums text-slate-600">{fmt(summary.governance.unknown)}</span>
              {' of '}
              <span className="tabular-nums">{fmt(summary.total)}</span>
              {' agents could not be assessed — that bar is the absence of a verdict, not a'
                + ' violation. % Compliant above is a share of the '}
              <span className="tabular-nums">{fmt(summary.total - summary.governance.unknown)}</span>
              {' that could be.'}
            </p>
          )}
        </div>

        {/* Risk tiers — fleet/ops lens only */}
        {!isRegistry && (
        <div className={card}>
          <h3 className="text-sm font-semibold text-slate-900 mb-3">Risk Distribution</h3>
          <div className="grid grid-cols-4 gap-2">
            {(['critical', 'high', 'medium', 'low'] as const).map(t => (
              <div key={t} className={`rounded-lg p-2.5 text-center ${riskMeta[t].bg}`}>
                <div className={`text-lg font-bold tabular-nums ${riskMeta[t].text}`}>{fmt(summary.risk[t])}</div>
                <div className={`text-[9px] font-semibold uppercase tracking-wide ${riskMeta[t].text}`}>{riskMeta[t].label}</div>
              </div>
            ))}
          </div>
          {/* The fifth bucket, rendered only when it is non-zero and deliberately NOT
              styled as a risk tier — it is the absence of an assessment, not a low one.
              Without it these four tiles silently summed to less than the fleet, which is
              how "all 38 agents are high risk" read as a complete picture. */}
          {summary.riskNotDetermined > 0 && (
            <div
              className="mt-2 rounded-lg p-2.5 bg-slate-50 border border-slate-200/60 flex items-baseline justify-between"
              title="Risk is a composite of autonomy scope, environment, open incidents and policy attachment. On a Bedrock/AgentCore estate the first three have no AWS source, so these agents have no score. They are not low risk; they are unassessed."
            >
              <span className="text-[9px] font-semibold uppercase tracking-wide text-slate-500">Not determined</span>
              <span className="text-lg font-bold tabular-nums text-slate-500">{fmt(summary.riskNotDetermined)}</span>
            </div>
          )}
        </div>
        )}

        {/* Scope (AWS Scoping Matrix L1-L4) */}
        <div className={card}>
          <h3 className="text-sm font-semibold text-slate-900 mb-3">Autonomy Scope (L1–L4)</h3>
          <div className="space-y-1.5">
            {([4, 3, 2, 1] as AgentScopeLevel[]).map(scope => {
              const n = summary.scope[scope];
              // Bars are a share of the agents with a DECLARED scope. Over the fleet,
              // four empty bars beside 38 agents read as "every agent is unclassified
              // L0"; over the declared subset they read as what they are.
              const pct = scopeDeclared > 0 ? Math.round((n / scopeDeclared) * 100) : 0;
              const meta = AGENT_SCOPE_META[scope];
              return (
                <div key={scope} className="flex items-center gap-2 text-[11px]">
                  <span className="w-14 text-slate-500">L{scope}</span>
                  <div className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, background: meta.color }} />
                  </div>
                  <span className="w-20 text-right tabular-nums text-slate-600">{fmt(n)}</span>
                  <span className="w-24 text-slate-400 truncate">{meta.name}</span>
                </div>
              );
            })}
          </div>
          {summary.scopeNotDetermined > 0 && (
            <div
              className="mt-2.5 pt-2.5 border-t border-slate-100 text-[10px] text-slate-500"
              title="Autonomy scope is an AVA governance concept. Neither Bedrock Agents nor AgentCore runtimes carry a scope field or tag, so it has to be declared by an operator before this distribution can be complete."
            >
              <span className="font-semibold tabular-nums text-slate-600">{fmt(summary.scopeNotDetermined)}</span>
              {' of '}
              <span className="tabular-nums">{fmt(summary.total)}</span>
              {' agents have no declared scope — AWS publishes no scope attribute, so the bars above cover only the '}
              <span className="tabular-nums">{fmt(scopeDeclared)}</span>
              {' that do.'}
            </div>
          )}
        </div>
      </div>

      {/* Segment heatmap: segment × scope, cell = % compliant */}
      <div className={card}>
        <div className="flex items-center justify-between mb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
              Compliance Heatmap
              {/* WHICH PRODUCER MADE THESE ROWS. The segment list and the %Comp column
                  come from /govern/fleet/segments when it answered live, so that fan-out's
                  coverage is the right thing to badge; over the client fallback there is
                  no server read to claim coverage for and the Live badge is withheld
                  entirely rather than being hung over locally derived values. */}
              {segmentsAreServerSide
                ? <RegionCoverageBadge regions={server.segmentRegions} noun="Segment rows" />
                : useRealData && <MockDataBadge integration="Segments derived client-side from the agent registry — the server segment rollup did not answer" />}
            </h3>
            <p className="text-[10px] text-slate-400">
              Cell = % compliant over the agents in that cell whose governance could be
              DETERMINED; a blank cell is one with none. Click a row to focus the attention
              queue.
              {segmentsAreServerSide
                ? ' Rows, totals and % Comp are the server rollup; the per-scope columns'
                  + ' are not published per segment and are derived from the registry, so'
                  + ' they are blank wherever no autonomy scope has been declared.'
                : ''}
            </p>
          </div>
          <label className="flex items-center gap-2 text-[11px] text-slate-600">
            Group by
            <select value={groupBy} onChange={e => { setGroupBy(e.target.value as typeof groupBy); setFilterBU(null); }}
              className="px-2 py-1 border border-slate-200 rounded-md text-[11px] focus:outline-none focus:border-blue-500">
              <option value="businessUnit">Business Unit</option>
              <option value="provider">Provider</option>
              <option value="environment">Environment</option>
            </select>
          </label>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[11px] min-w-[560px]">
            <thead>
              <tr className="text-slate-400">
                <th scope="col" className="text-left font-medium py-1.5 pr-3">{groupBy === 'businessUnit' ? 'Business Unit' : groupBy === 'provider' ? 'Provider' : 'Environment'}</th>
                {([1, 2, 3, 4] as AgentScopeLevel[]).map(s => <th scope="col" key={s} className="font-medium py-1.5 px-1 text-center">L{s}</th>)}
                <th scope="col" className="font-medium py-1.5 pl-3 text-right">Agents</th>
                <th scope="col" className="font-medium py-1.5 pl-3 text-right">% Comp</th>
              </tr>
            </thead>
            <tbody>
              {scopeHeatmap.map(row => {
                const seg = segments.find(s => s.key === row.key)!;
                const isFocused = filterBU === row.key && groupBy === 'businessUnit';
                const focusable = groupBy === 'businessUnit';
                return (
                  <tr
                    key={row.key}
                    {...(focusable ? rowButtonProps(() => setFilterBU(filterBU === row.key ? null : row.key), `Focus attention queue on ${row.key}`) : {})}
                    className={`border-t border-slate-100 ${focusable ? 'cursor-pointer hover:bg-slate-50/60 focus:outline-none focus:bg-blue-50/50' : ''} ${isFocused ? 'bg-blue-50/50' : ''}`}
                  >
                    <td className="py-1.5 pr-3 font-medium text-slate-700">{row.key}</td>
                    {row.cols.map(c => (
                      <td key={c.scope} className="py-1 px-1 text-center">
                        {/* THREE states, not two. `c.count === 0` is an empty cell;
                            `c.pct === null` with a non-zero count is a cell whose agents
                            exist but could not be assessed — that one used to score 0%
                            and paint red, and an EMPTY cell used to score 100% and paint
                            emerald. Both were verdicts on nothing. */}
                        {c.count === 0 ? (
                          <span className="text-slate-200" title="No agent in this segment has this declared autonomy scope.">·</span>
                        ) : c.pct === null ? (
                          <span
                            className="inline-block w-full rounded px-1 py-0.5 bg-slate-100 text-slate-400 font-semibold tabular-nums"
                            title={`${c.count} agent(s), none of whose governance could be determined. Not a 0% — no verdict was reached for any of them.`}
                          >—</span>
                        ) : (
                          <span className="inline-block w-full rounded px-1 py-0.5 text-white font-semibold tabular-nums" style={{ background: cellColor(c.pct) }} title={`${c.count} agents, ${c.determined} assessed · ${c.pct}% of the assessed are compliant`}>{c.pct}</span>
                        )}
                      </td>
                    ))}
                    <td className="py-1.5 pl-3 text-right tabular-nums text-slate-600">
                      {fmt(seg.total)}
                      {seg.unknown > 0 && (
                        <span className="text-slate-400" title={`${seg.unknown} of ${seg.total} could not be assessed`}> ({fmt(seg.total - seg.unknown)} assessed)</span>
                      )}
                    </td>
                    {/* Em dash, never 0%. `pctCompliant` is null when no agent in the
                        segment could be assessed, and the old `number` type forced a 0
                        into the rose band — a measured failure manufactured from
                        unanswered questions. The ordering comparisons are guarded by the
                        explicit null test, because `null >= 80` is false but `null >= 0`
                        is TRUE and this repo has been bitten by that family. */}
                    <td className={`py-1.5 pl-3 text-right tabular-nums font-semibold ${seg.pctCompliant === null ? 'text-slate-400' : seg.pctCompliant >= 80 ? 'text-emerald-600' : seg.pctCompliant >= 60 ? 'text-amber-600' : 'text-rose-600'}`}>
                      {seg.pctCompliant === null
                        ? <span title="No agent in this segment had a determinable governance status, so no share is published. Not 0%.">—</span>
                        : `${seg.pctCompliant}%`}
                    </td>
                  </tr>
                );
              })}
              {scopeHeatmap.length === 0 && (
                <tr className="border-t border-slate-100">
                  <td colSpan={7} className="py-3 text-center text-[11px] text-slate-400">
                    No per-agent detail available for this fleet — the segment × scope breakdown needs the agent registry.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Exception queue */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
              {isRegistry ? 'Coverage Gaps' : 'Attention Queue'}
              {/* Gated on server.queue, not on isLive: over clientQueue the rows are derived
                  locally and the exceptions fan-out never produced them. */}
              {useRealData && server.queue && (
                <RegionCoverageBadge regions={server.queueRegions} noun="This queue" />
              )}
            </h3>
            <p className="text-[10px] text-slate-400">
              {isRegistry ? 'Registered agents with governance gaps' : 'Top'} {queue.length} of {fmt(summary.needsAttention)} agents {isRegistry ? 'to remediate' : 'needing action'}{filterBU ? `, filtered to ${filterBU}` : ''}, ranked by risk × scope × incidents × policy gaps.
            </p>
          </div>
          {filterBU && (
            <button onClick={() => setFilterBU(null)} className="text-[11px] text-blue-600 hover:text-blue-700 font-medium">Clear filter</button>
          )}
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th scope="col" className="py-2 px-5 text-left font-medium">Agent</th>
              <th scope="col" className="py-2 px-2 text-left font-medium">Business Unit</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Scope</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Env</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Governance</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Risk</th>
              <th scope="col" className="py-2 px-2 text-center font-medium">Incidents</th>
              <th scope="col" className="py-2 px-3 text-left font-medium">Why flagged</th>
            </tr>
          </thead>
          <tbody>
            {queue.slice(0, 25).map(a => {
              // THE SERVER'S REASONS WIN WHEN THE SERVER PRODUCED THE ROW.
              //
              // The backend publishes a nine-arm `reasons` list, it is declared on
              // `FleetExceptionAgent` in client.ts, and `toClientQueue` dropped it — so
              // this block re-derived a shorter one from the same row and lost every arm
              // that depends on server-only state (a dangling use-case reference, the
              // seeded-incident disclosure). The identical defect was found and fixed
              // SERVER-side and documented as such; the frontend mapper was never
              // updated. The client derivation stays for the fallback arm, which
              // `clientQueue` still needs.
              //
              // Each reason names a measured fact or names the missing measurement.
              // `if (!a.hasPolicy)` fired on an unreadable policy state as well as a
              // confirmed-absent one, so an operator read "no policy" as a finding when
              // the honest statement is "I could not check".
              const derived: string[] = [];
              if (a.governanceStatus === 'blocked') derived.push('blocked');
              else if (a.governanceStatus === 'review_needed') derived.push('review needed');
              else if (a.governanceStatus === 'unknown') derived.push('governance not determined');
              if (a.hasPolicy === false) derived.push('no policy attached');
              else if (a.hasPolicy === null) derived.push('policy state unreadable');
              if (a.openIncidents) derived.push(`${a.openIncidents} open incident${a.openIncidents > 1 ? 's' : ''}`);
              if (a.scopeLevel === null) derived.push('no autonomy scope declared');
              else if (a.scopeLevel === 4 && a.environment === 'prod') derived.push('prod full-agency');
              if (a.networkMode?.toUpperCase() === 'PUBLIC') derived.push('public network mode');
              const reasons = a.reasons && a.reasons.length > 0 ? a.reasons : derived;
              const t = riskTier(a.riskScore);
              return (
                <tr key={a.id} className="border-t border-slate-100">
                  <td className="py-2 px-5 font-medium text-slate-800">{a.name}</td>
                  {/* `businessUnit` is null when the only candidate was a mapper's owner
                      placeholder ('AWS Account', 'Build Module'). Rendered as the shared
                      not-determined label, never as the placeholder itself. */}
                  <td className="py-2 px-2 text-slate-600">
                    {a.businessUnit ?? (
                      <span className="text-slate-400" title="No business unit was measured for this agent. Neither AWS list call returns an owner, and no use-case declaration resolved one.">{NOT_DETERMINED}</span>
                    )}
                  </td>
                  <td className="py-2 px-2 text-center">
                    {a.scopeLevel === null ? (
                      <span className="text-[10px] text-slate-400" title="No autonomy scope has been declared for this agent. AWS publishes no scope attribute, so this is unmeasured rather than L1.">—</span>
                    ) : (
                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded text-white" style={{ background: AGENT_SCOPE_META[a.scopeLevel].color }}>L{a.scopeLevel}</span>
                    )}
                  </td>
                  <td className="py-2 px-2 text-center text-[11px] text-slate-500">
                    {a.environment ?? <span className="text-slate-400" title="No environment/env/stage tag exists on this resource, so its environment is unmeasured.">—</span>}
                  </td>
                  <td className="py-2 px-2 text-center"><span className={`text-[11px] font-semibold ${govMeta[a.governanceStatus].text}`}>{govMeta[a.governanceStatus].label}</span></td>
                  <td className="py-2 px-2 text-center">
                    {t === null || a.riskScore === null ? (
                      <span className="text-[11px] text-slate-400" title="Risk could not be scored: the composite needs autonomy scope, environment, open incidents and policy attachment, and those are unmeasured for this agent. Shown as no score rather than as a low one.">—</span>
                    ) : (
                      <span className={`text-[11px] font-semibold px-1.5 py-0.5 rounded ${riskMeta[t].bg} ${riskMeta[t].text}`}>{a.riskScore}</span>
                    )}
                  </td>
                  <td className="py-2 px-2 text-center tabular-nums text-slate-600">{a.openIncidents ?? '—'}</td>
                  <td className="py-2 px-3 text-[10px] text-slate-500">{reasons.join(' · ')}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {queue.length > 25 && (
          <div className="px-5 py-2.5 text-[10px] text-slate-400 border-t border-slate-100">
            Showing top 25 by attention score. {fmt(queue.length - 25)} more in queue · {fmt(summary.needsAttention - queue.length)} beyond the top 100 cap.
          </div>
        )}
      </div>

    </div>
  );
}
