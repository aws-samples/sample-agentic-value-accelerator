/**
 * AgentDataProfiles — Data sources and protection status per deployed agent
 */

import { Link } from 'react-router-dom';
import { PieChart, Pie, Cell, ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import { useDataGovernance } from './useDataGovernance';
// No MockDataBadge here any more: with the guardrail binding joined from each
// deployment's own record, every value this page renders is a live read. The one
// genuinely-unknown case (a dangling GUARDRAIL_ID) is surfaced as its own state rather
// than by badging the whole page as demo data.
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { Icon } from '../icons';
import EmptyState from '../EmptyState';
import StatCard from '../StatCard';
import { tooltipStyle } from './dataGovernanceData';

export default function AgentDataProfiles() {
  const dg = useDataGovernance();

  // A bare, unlabelled spinner on an otherwise blank page for the whole cold load reads
  // as a broken route rather than a slow one — there was no title, no breadcrumb and no
  // text of any kind. The page chrome and a labelled loading state render immediately, as
  // `AiEstateInventory` and `DataLineage` already do, so the user can see WHERE they are
  // and WHAT is being waited on.
  if (dg.loading) {
    return (
      <div className="min-h-[calc(100vh-4rem)] relative">
        <div className="relative max-w-7xl mx-auto px-6 py-10">
          <Link to="/govern/data" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
            ← Data Governance
          </Link>
          <div className="mt-3 mb-6">
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Agent Data Profiles</h1>
              <PendingDataBadge api="Deployments + guardrail templates" />
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              Data sources and guardrail protection per deployed agent, resolved from each deployment's own
              GUARDRAIL_ID.
            </p>
          </div>
          <div className="flex items-center justify-center h-64">
            <div className="flex flex-col items-center gap-3">
              <div className="w-8 h-8 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
              <span className="text-sm text-slate-500">Reading deployments and guardrail templates…</span>
              <span className="text-xs text-slate-400">A cold read of the full governance aggregate can take up to a minute.</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (dg.error) {
    return (
      <div className="max-w-7xl mx-auto px-6 py-10">
        <div className="bg-rose-50 rounded-xl border border-rose-200 p-8 text-center">
          <p className="text-rose-700 mb-4">{dg.error}</p>
          <button
            onClick={dg.refresh}
            className="px-4 py-2 bg-rose-600 text-white rounded-lg text-sm font-medium hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const profiles = dg.agentProfiles;

  // Three mutually exclusive buckets, read off the hook's tri-state `protectionStatus`.
  // `guardrails.length > 0` is deliberately NOT the test: it is 0 both for a deployment
  // that names no guardrail (measured absence) and for one whose `GUARDRAIL_ID` dangles
  // (unknown), and collapsing those two is what made this page's old coverage figure
  // meaningless in the other direction.
  // WHETHER THE TEMPLATE STORE WAS READ AT ALL. Every binding below resolves against that
  // store, so with it unread EVERY referencing deployment resolves to nothing: `protected`
  // collapses to 0 and the whole remainder is reported as a dangling reference. Gate on the
  // state, never on the counts — the counts read identically in both cases.
  const storeMeasured = dg.templateStore.state === 'measured';
  /**
   * ONE sentence for why the binding figures are withheld, built once per file so the
   * banner and the tiles cannot disagree about the reason. `templateStore.note` passes
   * through VERBATIM — the backend's own sentence, naming the table and the region it
   * searched. The fallback names NO cause.
   */
  const storeWhy = dg.templateStore.note
    ?? 'The guardrail template read has not answered, so there is no binding to report.';

  const protectedAgents = profiles.filter(a => a.protectionStatus.hasGuardrails === true).length;
  const unprotectedAgents = profiles.filter(a => a.protectionStatus.hasGuardrails === false).length;
  const unmeasuredAgents = profiles.filter(a => a.protectionStatus.hasGuardrails === null).length;
  // Percentage over the MEASURED denominator only. Dividing by every deployment would
  // charge the unknowns against coverage as if they had been measured as unprotected.
  //
  // Both are NULL over an unread store rather than 0 / 0%: "0 of N agents protected" is the
  // plausible wrong answer this gate exists to stop, and `protectedPct` used to fall back
  // to a literal `0` when its denominator was empty, which is the same fabrication one
  // level down (a rate with no denominator is null, never zero).
  const measuredAgents = storeMeasured ? protectedAgents + unprotectedAgents : null;
  const protectedCount = storeMeasured ? protectedAgents : null;
  const protectedPct = measuredAgents !== null && measuredAgents > 0 && protectedCount !== null
    ? Math.round((protectedCount / measuredAgents) * 100)
    : null;

  // Data-class exposure, summed over agents whose bound guardrail is readable. A null
  // summary is an unknown, so it is EXCLUDED from the total rather than added as a zero.
  const measuredProfiles = profiles.filter(a => a.dataProtectionSummary.piiEntitiesProtected !== null);
  const totalPii = measuredProfiles.reduce((sum, a) => sum + (a.dataProtectionSummary.piiEntitiesProtected?.length ?? 0), 0);
  const totalFilters = measuredProfiles.reduce((sum, a) => sum + (a.dataProtectionSummary.contentFiltersActive?.length ?? 0), 0);
  const totalRegexes = measuredProfiles.reduce((sum, a) => sum + (a.dataProtectionSummary.sensitiveRegexes?.length ?? 0), 0);

  // Donut: protected / unprotected / unmeasured. The third slice is not optional —
  // without it a dangling guardrail reference would silently land in one of the other two.
  const protectionData = [
    { name: 'Protected', value: protectedAgents, color: '#10b981' },
    { name: 'Unprotected', value: unprotectedAgents, color: '#ef4444' },
    { name: 'Unmeasured', value: unmeasuredAgents, color: '#f59e0b' },
  ].filter(d => d.value > 0);

  // Bar chart: data-class control coverage per agent. Agents with an unreadable binding
  // are omitted entirely — plotting them would draw a zero-height bar that reads as a
  // measured "no controls".
  const coverageData = measuredProfiles.map(a => ({
    name: a.deploymentName.length > 14 ? `${a.deploymentName.slice(0, 13)}…` : a.deploymentName,
    pii: a.dataProtectionSummary.piiEntitiesProtected?.length ?? 0,
    filters: a.dataProtectionSummary.contentFiltersActive?.length ?? 0,
    regexes: a.dataProtectionSummary.sensitiveRegexes?.length ?? 0,
  }));

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <Link to="/govern/data" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
          ← Data Governance
        </Link>

        <div className="flex items-end justify-between mt-3 mb-6">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Agent Data Profiles</h1>
              {/* Live, and specifically because the binding is no longer invented: every
                  value on this page is read from the deployment's own deploy-time record
                  joined to the guardrail template it names. The BINDING is measured for
                  every deployment — a missing `GUARDRAIL_ID` is itself a measurement. Only
                  the config behind a DANGLING id is unknown, and that subset is called out
                  by the banner below and its own donut slice rather than by demoting the
                  whole page to Demo.
                  GATED on the template store from 2026-12-08: the JOIN is only a
                  measurement when the store on the right-hand side of it was read, and
                  `live={false}` renders as a MockDataBadge by design. */}
              <LiveDataBadge live={storeMeasured} source="Deployment GUARDRAIL_ID → Bedrock guardrail templates" />
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              Data sources, protection status, and guardrail configuration for each deployed agent.
            </p>
          </div>
        </div>

        {/* STORE-UNREADABLE DISCLOSURE, and it must come FIRST: over an unread store every
            referencing deployment looks dangling, so the banner below would report an
            integrity defect — "matches no guardrail template known to this platform" — for
            an estate that may have none. That is a cause nothing here measured. */}
        {!storeMeasured && (
          <div className="mb-6 p-3 bg-slate-50 border border-slate-200 rounded-xl flex items-start gap-2">
            <Icon name="minus-circle" className="w-4 h-4 text-slate-500 flex-shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="text-xs text-slate-700">
                <strong>Guardrail protection could not be measured.</strong>{' '}
                The guardrail template store was not read, so each deployment's{' '}
                <code className="font-mono">GUARDRAIL_ID</code> cannot be resolved. Protected and unprotected
                counts are withheld rather than shown as zero, and no deployment is reported as having a
                dangling reference.
              </p>
              <div className="mt-1.5"><NotMeasuredChip title={storeWhy} /></div>
            </div>
          </div>
        )}

        {/* Dangling-reference disclosure. Renders ONLY when there is something to disclose —
            the former unconditional banner said per-agent coverage was an approximation,
            which is now false and would under-claim measured data. Gated on the store too:
            see the banner above for why. */}
        {storeMeasured && unmeasuredAgents > 0 && (
          <div className="mb-6 p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2">
            <Icon name="information-circle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <p className="text-xs text-amber-800">
              <strong>{unmeasuredAgents} of {profiles.length} deployments have an unresolved guardrail reference.</strong>{' '}
              Those deployments name a <code className="font-mono">GUARDRAIL_ID</code> that matches no guardrail
              template known to this platform — a guardrail deleted out from under a live deployment, a stale
              parameter, or a cross-account id. Something IS attached in AWS, but its configuration cannot be read
              here, so those agents count as neither protected nor unprotected and are excluded from the coverage
              percentage and the per-agent control chart.
            </p>
          </div>
        )}

        {/* KPIs */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
          <StatCard label="Agents Deployed" value={profiles.length} variant="info" sub="across all accounts" />
          {/* Measured, and the sub-line states the denominator it was measured against —
              the unknowns are named rather than folded into the percentage. */}
          <StatCard
            label="Protected Agents"
            value={protectedCount === null ? NOT_MEASURED : protectedCount}
            variant={protectedCount ? 'success' : 'muted'}
            sub={protectedCount === null
              ? <NotMeasuredChip title={storeWhy} />
              : measuredAgents
                ? `${protectedPct}% of ${measuredAgents} measured${unmeasuredAgents ? ` · ${unmeasuredAgents} unresolved` : ''}`
                : unmeasuredAgents ? `${unmeasuredAgents} unresolved · none measurable` : 'no deployments'}
          />
          {/* Account-wide guardrail CATALOG figure, not a per-agent one: the count of
              distinct PII entity types configured across every guardrail template. That is
              a live read when the template store answered — and NULL, never 0, when it did
              not: `[].length` over an unreadable table is a well-typed fabrication. */}
          <StatCard
            label="PII Types Configured"
            value={dg.summary.uniquePiiTypes === null
              ? NOT_MEASURED
              : dg.summary.uniquePiiTypes.length}
            variant={dg.summary.uniquePiiTypes === null ? 'muted' : 'default'}
            sub={dg.summary.uniquePiiTypes === null
              ? <NotMeasuredChip title={storeWhy} />
              : 'unique classes, all guardrails'}
          />
          {/* Gated on last24hEventsLive: the counters are zero both when the telemetry
              read failed and when no guardrail exists to generate traffic, so a bare 0
              here read as "nothing was blocked today" for an estate nothing had
              measured. The two non-live cases are distinguished because they have
              different fixes. */}
          <StatCard
            label="Events (24h)"
            value={dg.summary.last24hEventsLive
              && typeof dg.summary.last24hEvents.total === 'number'
              ? dg.summary.last24hEvents.total
              : NOT_MEASURED}
            variant={dg.summary.last24hEventsLive && dg.summary.last24hEvents.blocked ? 'warning' : 'muted'}
            sub={
              dg.summary.last24hEventsLive
                // `blocked` is NULL whenever AWS did not report InvocationsBlocked, which is
                // always — there is no such series. This used to interpolate the null
                // straight into the string, rendering the literal text "null blocked".
                ? dg.summary.last24hEvents.blocked === null
                  ? 'refusals not measured'
                  : `${dg.summary.last24hEvents.blocked} blocked`
                // 'no-active-guardrails' is only reachable now when the store ANSWERED and
                // holds no active guardrail. The store-unreadable case has its own arm,
                // because "there is nothing to look at" and "we could not look" are
                // different findings with different fixes.
                : dg.summary.last24hEventsStatus === 'no-active-guardrails'
                  ? 'no active guardrail'
                  : dg.summary.last24hEventsStatus === 'guardrails-unreadable'
                    ? <NotMeasuredChip title={storeWhy} />
                    : 'telemetry unavailable'
            }
          />
        </div>

        {profiles.length > 0 && (
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_2fr] gap-4 mb-6">
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-slate-900">Guardrail Coverage</h3>
                {/* Each slice is one deployment's own deploy-time record. The "Unmeasured"
                    slice is what makes this honest — the chart has somewhere to put a
                    dangling reference instead of rounding it into Unprotected. Gated on the
                    template store: with it unread, every referencing deployment lands in
                    that slice for a reason the chart cannot show. */}
                <LiveDataBadge live={storeMeasured} source="Deployment GUARDRAIL_ID → Bedrock guardrail templates" />
              </div>
              <ResponsiveContainer width="100%" height={200}>
                <PieChart>
                  <Pie data={protectionData} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={50} outerRadius={80} paddingAngle={2}>
                    {protectionData.map((d) => <Cell key={d.name} fill={d.color} />)}
                  </Pie>
                  <Tooltip contentStyle={tooltipStyle} />
                </PieChart>
              </ResponsiveContainer>
              <div className="flex items-center justify-center gap-4 -mt-2">
                {protectionData.map(d => (
                  <span key={d.name} className="flex items-center gap-1.5 text-[11px] text-slate-600">
                    <span className="w-2.5 h-2.5 rounded-full" style={{ background: d.color }} />{d.name} ({d.value})
                  </span>
                ))}
              </div>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-slate-900">Data-Class Control Coverage per Agent</h3>
                {/* Each bar is the PII / filter / regex config of the ONE guardrail that
                    agent is bound to. Before the join these bars were identical across
                    every agent, because each was the account-wide union. Gated on the
                    template store, which is where that config is read from. */}
                <LiveDataBadge live={storeMeasured} source="Bound guardrail template config" />
              </div>
              {unmeasuredAgents > 0 && (
                <div className="text-[10px] mb-2">
                  {storeMeasured ? (
                    <span className="text-amber-700">
                      {unmeasuredAgents} agent{unmeasuredAgents === 1 ? '' : 's'} omitted: guardrail reference
                      unresolved, so its control counts are unknown rather than zero.
                    </span>
                  ) : (
                    // Same omission, different and honest reason — it is the store, not the
                    // reference, and this chart would otherwise be empty with no explanation.
                    <span className="text-slate-500 inline-flex items-center gap-1.5 flex-wrap">
                      <NotMeasuredChip title={storeWhy} />
                      {unmeasuredAgents} agent{unmeasuredAgents === 1 ? '' : 's'} omitted: the guardrail template
                      store was not read, so no bound configuration could be resolved.
                    </span>
                  )}
                </div>
              )}
              <ResponsiveContainer width="100%" height={220}>
                <BarChart data={coverageData} margin={{ left: 4, right: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="name" tick={{ fill: '#94a3b8', fontSize: 10 }} interval={0} />
                  <YAxis allowDecimals={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="pii" stackId="a" fill="#8b5cf6" name="PII Types" />
                  <Bar dataKey="filters" stackId="a" fill="#3b82f6" name="Content Filters" />
                  <Bar dataKey="regexes" stackId="a" fill="#f59e0b" radius={[4, 4, 0, 0]} name="Sensitive Regexes" />
                </BarChart>
              </ResponsiveContainer>
              {/* The three legend totals are sums over `measuredProfiles`. With NO profile
                  measurable — every deployment's binding unresolved, which is the whole
                  fleet over an unreadable template store — the sums come out 0 beside an
                  empty chart: three counts with no population. An em dash instead, since
                  summing nothing is not a measurement of zero. */}
              <div className="flex items-center justify-center gap-4 mt-1 text-[11px] text-slate-600">
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#8b5cf6' }} />PII ({measuredProfiles.length === 0 ? NOT_MEASURED : totalPii})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#3b82f6' }} />Filters ({measuredProfiles.length === 0 ? NOT_MEASURED : totalFilters})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#f59e0b' }} />Regexes ({measuredProfiles.length === 0 ? NOT_MEASURED : totalRegexes})</span>
              </div>
            </div>
          </div>
        )}

        {profiles.length === 0 ? (
          <div className="bg-slate-50 rounded-xl border border-slate-200 py-6">
            <EmptyState
              icon="computer-desktop"
              title="No agents deployed"
              description="Deploy agents from the Applications catalog to see their data governance profiles, guardrails, and PII detection settings."
              actionLabel="Browse Applications"
              actionLink="/applications"
              tips={['Each deployed agent shows its data sources and protection status', 'Track PII entities protected per guardrail']}
            />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-4">
            {dg.agentProfiles.map(agent => (
              <div key={agent.deploymentId} className="bg-white rounded-xl border border-slate-200 p-5">
                <div className="flex items-start justify-between mb-4">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-900">{agent.deploymentName}</h4>
                    <p className="text-xs text-slate-500 mt-0.5">{agent.templateId}</p>
                  </div>
                  <span className={`text-[10px] px-2 py-1 rounded font-medium ${
                    agent.status === 'deployed' ? 'bg-emerald-100 text-emerald-700' :
                    agent.status === 'failed' ? 'bg-rose-100 text-rose-700' :
                    'bg-amber-100 text-amber-700'
                  }`}>
                    {agent.status}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-4 mb-4">
                  <div>
                    <div className="text-[10px] text-slate-500 mb-1">AWS Account</div>
                    {/* Masked to `************` by the backend. `??` not `||`, so a
                        masked (i.e. measured) account never falls through to the
                        placeholder — only a record that resolved no account does. */}
                    <div className="text-xs font-mono text-slate-700">{agent.awsAccount ?? '—'}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 mb-1">Region</div>
                    <div className="text-xs text-slate-700">{agent.awsRegion}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 mb-1">Created By</div>
                    <div className="text-xs text-slate-700">{agent.createdBy}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 mb-1">Created</div>
                    <div className="text-xs text-slate-700">{new Date(agent.createdAt).toLocaleDateString()}</div>
                  </div>
                </div>

                {/* Three rendered states, one per value of `protectionStatus.hasGuardrails`.
                    The dangling case must not borrow either of the other two presentations:
                    it is the only one where the platform does not know the answer. */}
                {agent.danglingGuardrailId && !storeMeasured ? (
                  // The row-level mirror of the banner at the top: the reference did not
                  // resolve because the store was not read, so "matches no guardrail
                  // template known to this platform" would be a cause nothing measured.
                  // The id itself IS measured — it comes off the deployment record — so it
                  // is still shown.
                  <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
                    <div className="text-[10px] font-semibold text-slate-600 mb-1 flex items-center gap-1.5">
                      <Icon name="minus-circle" className="w-3.5 h-3.5" />
                      Guardrail binding not measured
                    </div>
                    <div className="text-[10px] text-slate-500">
                      References <span className="font-mono">{agent.danglingGuardrailId}</span>. The guardrail
                      template store was not read, so whether that id resolves is{' '}
                      <span className="font-medium">unknown</span> — and so are PII types and content filters.
                    </div>
                    <div className="mt-1.5"><NotMeasuredChip title={storeWhy} /></div>
                  </div>
                ) : agent.danglingGuardrailId ? (
                  <div className="p-3 bg-amber-50 rounded-lg border border-amber-200">
                    <div className="text-[10px] font-semibold text-amber-800 mb-1 flex items-center gap-1.5">
                      <Icon name="exclamation-triangle" className="w-3.5 h-3.5" />
                      Guardrail reference unresolved
                    </div>
                    <div className="text-[10px] text-amber-800">
                      References <span className="font-mono">{agent.danglingGuardrailId}</span>, which matches no
                      guardrail template known to this platform. PII types and content filters are{' '}
                      <span className="font-medium">unknown</span> — not zero.
                    </div>
                  </div>
                ) : agent.protectionStatus.hasGuardrails === false ? (
                  <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
                    <div className="text-[10px] font-semibold text-slate-600 mb-1">Data Protection</div>
                    <div className="text-[10px] text-slate-500">
                      No guardrail attached. The deployment record names no{' '}
                      <span className="font-mono">GUARDRAIL_ID</span>, which is a measured absence.
                    </div>
                  </div>
                ) : (
                  <div className="p-3 bg-slate-50 rounded-lg">
                    <div className="text-[10px] font-semibold text-slate-600 mb-2">Data Protection</div>
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2 text-[10px]">
                        <span className="text-slate-500">Guardrails:</span>
                        <span className="text-emerald-600 font-medium">{agent.guardrails.length}</span>
                      </div>
                      <div className="flex items-start gap-2 text-[10px]">
                        <span className="text-slate-500 flex-shrink-0">PII Types:</span>
                        <span className="text-violet-600 font-medium">
                          {agent.dataProtectionSummary.piiEntitiesProtected?.join(', ') || 'None configured'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[10px]">
                        <span className="text-slate-500">Content Filters:</span>
                        <span className="text-blue-600 font-medium">
                          {agent.dataProtectionSummary.contentFiltersActive?.length ?? 0}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {agent.guardrails.length > 0 && (
                  <div className="mt-3 pt-3 border-t border-slate-100">
                    <div className="text-[10px] text-slate-500 mb-2">Guardrail Attached</div>
                    <div className="flex flex-wrap gap-1">
                      {agent.guardrails.map(g => (
                        <span
                          key={g.templateId}
                          className="text-[9px] px-2 py-0.5 bg-emerald-100 text-emerald-700 rounded"
                          title={`Bound via the deployment's GUARDRAIL_ID = ${g.guardrailId ?? 'unknown'} (template ${g.templateId}, status ${g.status})`}
                        >
                          {g.name}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
