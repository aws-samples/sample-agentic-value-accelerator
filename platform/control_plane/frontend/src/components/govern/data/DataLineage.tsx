/**
 * DataLineage — Data Provenance & Lineage.
 *
 * The ML provenance graph on this page is REAL: it comes from
 * `GET /govern/sagemaker/lineage` (sagemaker:ListArtifacts + ListContexts +
 * ListAssociations). That endpoint already existed and was read by `useModelLineage` only
 * — this page ignored it and instead paired four unrelated feeds by modulo index into an
 * invented Caller -> Agent -> Guardrail -> Model -> Response chain. Those fabricated edges
 * are gone.
 *
 * Guardrail protection is per deployment, through the shared resolver, in THREE states:
 * protected / unprotected / unknown. It used to be two, and `unprotectedFlows` was
 * structurally 0 because the hook asserted `hasGuardrails = activeGuardrails.length > 0`
 * for every flow.
 *
 * CloudTrail callers and Bedrock invocation telemetry are still shown, but as the
 * AGGREGATES they are — not stitched into a topology, because the stitching was the lie.
 *
 * The only Mock badge is on runtime request lineage, which SageMaker Lineage genuinely
 * cannot supply: it models ML build/deploy provenance and has neither a per-request entity
 * nor a guardrail entity.
 */

import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NotMeasuredChip } from '../KpiProvenance';
import {
  useDataLineage,
  RUNTIME_LINEAGE_INTEGRATION,
  type MlLineageKind,
  type MlLineageNode,
  type ProtectionState,
  type DeploymentProtectionFlow,
} from './useDataLineage';
import { Icon, type IconName } from '../icons';

const KIND_STYLE: Record<MlLineageKind, { bg: string; border: string; text: string; icon: IconName; label: string }> = {
  dataset: { bg: 'bg-blue-50', border: 'border-blue-200', text: 'text-blue-700', icon: 'circle-stack', label: 'Dataset' },
  model: { bg: 'bg-violet-50', border: 'border-violet-200', text: 'text-violet-700', icon: 'cpu-chip', label: 'Model' },
  image: { bg: 'bg-indigo-50', border: 'border-indigo-200', text: 'text-indigo-700', icon: 'cube', label: 'Image' },
  'model-group': { bg: 'bg-sky-50', border: 'border-sky-200', text: 'text-sky-700', icon: 'folder', label: 'Model group' },
  endpoint: { bg: 'bg-emerald-50', border: 'border-emerald-200', text: 'text-emerald-700', icon: 'plug', label: 'Endpoint' },
  job: { bg: 'bg-amber-50', border: 'border-amber-200', text: 'text-amber-700', icon: 'beaker', label: 'Job run' },
  deployment: { bg: 'bg-teal-50', border: 'border-teal-200', text: 'text-teal-700', icon: 'rocket-launch', label: 'Deployment' },
  other: { bg: 'bg-slate-50', border: 'border-slate-200', text: 'text-slate-600', icon: 'cube-transparent', label: 'Other' },
};

const PROTECTION_STYLE: Record<ProtectionState, { pill: string; icon: IconName; label: string }> = {
  protected: { pill: 'bg-emerald-100 text-emerald-700', icon: 'shield-check', label: 'Protected' },
  unprotected: { pill: 'bg-amber-100 text-amber-700', icon: 'exclamation-triangle', label: 'Unprotected' },
  // NOT a shade of "unprotected". A guardrail IS attached in AWS; its config is unreadable
  // from here, so no protection claim is a measurement.
  unknown: { pill: 'bg-slate-200 text-slate-700', icon: 'link-slash', label: 'Unknown' },
};

/** A measured number, or an em dash when the feed did not resolve. Never 0 for unknown. */
function Measured({ value }: { value: number | null }) {
  return <>{value === null ? '—' : value.toLocaleString()}</>;
}

function StatTile({
  label,
  value,
  tone = 'text-slate-900',
  hint,
}: {
  label: string;
  value: number | null;
  tone?: string;
  hint?: string;
}) {
  return (
    <div className="bg-white rounded-lg border border-slate-200 p-3" title={hint}>
      <div className="text-[10px] text-slate-500 uppercase tracking-wide">{label}</div>
      <div className={`text-xl font-bold ${value === null ? 'text-slate-400' : tone}`}>
        <Measured value={value} />
      </div>
    </div>
  );
}

function NodeChip({ node }: { node: MlLineageNode }) {
  const style = KIND_STYLE[node.kind];
  return (
    <div
      className={`${style.bg} border ${style.border} rounded-lg px-2.5 py-1.5 min-w-0 flex-1 ${
        node.referenceOnly ? 'border-dashed' : ''
      }`}
      title={`${node.entityType}\n${node.arn}${node.referenceOnly ? '\n\nKnown only by association reference — not returned by ListArtifacts/ListContexts.' : ''}`}
    >
      <div className="flex items-center gap-1.5">
        <Icon name={style.icon} className={`w-3.5 h-3.5 shrink-0 ${style.text}`} />
        <span className={`text-[9px] font-semibold uppercase tracking-wide ${style.text}`}>{node.entityType}</span>
        {node.referenceOnly && (
          <span title="Known only by association reference" className="inline-flex">
            <Icon name="information-circle" className="w-3 h-3 shrink-0 text-slate-400" />
          </span>
        )}
      </div>
      <div className="text-xs font-medium text-slate-900 truncate" title={node.label}>
        {node.label}
      </div>
    </div>
  );
}

function ProtectionPill({ state }: { state: ProtectionState }) {
  const style = PROTECTION_STYLE[state];
  return (
    <span className={`px-2 py-0.5 rounded-full text-[9px] font-semibold inline-flex items-center gap-1 ${style.pill}`}>
      <Icon name={style.icon} className="w-3 h-3" />
      {style.label}
    </span>
  );
}

/**
 * One deployment's protection row.
 *
 * `storeMeasured` is NOT decoration: over an unreadable template store every referencing
 * deployment resolves to nothing, so the `'unknown'` arm would tell every one of them that
 * its `GUARDRAIL_ID` matches "no known template" — a CAUSE nothing measured, reported as an
 * integrity defect. The id is still shown either way; it comes off the deployment record.
 */
function FlowRow({ flow, storeMeasured, storeWhy }: {
  flow: DeploymentProtectionFlow;
  storeMeasured: boolean;
  storeWhy: string;
}) {
  return (
    <tr className="border-b border-slate-100">
      <td className="py-2.5">
        <div className="font-medium text-slate-800">{flow.deploymentName}</div>
        <div className="text-[10px] text-slate-500 font-mono">{flow.deploymentId}</div>
      </td>
      <td className="py-2.5">
        <ProtectionPill state={flow.protectionState} />
      </td>
      <td className="py-2.5 text-slate-700">
        {flow.protectionState === 'unknown' && !storeMeasured ? (
          <span className="text-slate-500 inline-flex items-center gap-1.5 flex-wrap">
            References{' '}
            <code className="text-[10px] bg-slate-100 px-1 rounded">{flow.danglingGuardrailId}</code> — template
            store not read
            <NotMeasuredChip title={storeWhy} />
          </span>
        ) : flow.protectionState === 'unknown' ? (
          <span className="text-slate-500">
            References{' '}
            <code className="text-[10px] bg-slate-100 px-1 rounded">{flow.danglingGuardrailId}</code> — no known
            template
          </span>
        ) : flow.boundGuardrailName ? (
          <span>
            {flow.boundGuardrailName}
            {flow.boundGuardrailStatus && flow.boundGuardrailStatus !== 'active' && (
              <span className="ml-1 text-[10px] text-amber-600">({flow.boundGuardrailStatus})</span>
            )}
          </span>
        ) : (
          <span className="text-slate-500">No GUARDRAIL_ID set</span>
        )}
      </td>
      <td className="py-2.5 font-mono text-slate-700">
        <Measured value={flow.piiTypeCount} />
      </td>
      <td className="py-2.5 font-mono text-slate-700">
        <Measured value={flow.contentFilterCount} />
      </td>
      <td className="py-2.5 text-slate-500">{flow.awsRegion}</td>
    </tr>
  );
}

export default function DataLineage() {
  const lineage = useDataLineage();
  const [kindFilter, setKindFilter] = useState<MlLineageKind | 'all'>('all');

  const nodesById = useMemo(
    () => new Map(lineage.graph.nodes.map(n => [n.id, n])),
    [lineage.graph.nodes],
  );

  const kindCounts = useMemo(() => {
    const counts = new Map<MlLineageKind, number>();
    for (const n of lineage.graph.nodes) counts.set(n.kind, (counts.get(n.kind) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [lineage.graph.nodes]);

  const visibleNodes = useMemo(
    () => (kindFilter === 'all' ? lineage.graph.nodes : lineage.graph.nodes.filter(n => n.kind === kindFilter)),
    [lineage.graph.nodes, kindFilter],
  );

  // Whether the deployment register actually answered. Both the protection badge and the
  // collapsed zero-deployment line read this ONE value, so they cannot disagree about
  // whether a zero was measured.
  const deploymentsLive = lineage.sources.some(s => s.key === 'deployments' && s.live);

  // Whether the guardrail TEMPLATE STORE was read. Both protection counts are null exactly
  // when this is false, and the row-level claims change with it too — see `FlowRow`.
  const storeMeasured = lineage.templateStore.state === 'measured';
  /**
   * ONE sentence for why a protection figure is withheld, built once per file so the tiles,
   * the rows and the feed list cannot disagree about the reason. `templateStore.note` goes
   * through VERBATIM — the backend's own sentence, naming the table and the region it
   * searched. The fallback names NO cause.
   */
  const storeWhy = lineage.templateStore.note
    ?? 'The guardrail template read has not answered, so there is no protection count to report.';

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <Link
          to="/govern/data"
          className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium inline-flex items-center gap-1"
        >
          <Icon name="arrow-left" className="w-4 h-4" />
          Data Governance
        </Link>

        <div className="flex items-end justify-between mt-3 mb-6">
          <div>
            <div className="flex items-center gap-3 flex-wrap">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Data Lineage</h1>
              {/* BOTH of these sat outside the `lineage.loading` gate below, so for the
                  whole cold load the page asserted "Demo" and "0 of 5 live source feeds"
                  before a single feed had been read. `graph.live` is false and
                  `liveSourcesCount` is 0 at initial state, so neither was a reading — they
                  were defaults rendered as findings, and the end state is in fact
                  "Live (sagemaker-lineage) · 5 of 5". A pending badge is the honest claim
                  while the reads are in flight. */}
              {lineage.loading ? (
                <>
                  <PendingDataBadge api="SageMaker ML Lineage" />
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-400 border border-slate-200 font-medium">
                    checking {lineage.totalSourcesCount} source feeds…
                  </span>
                </>
              ) : (
                <>
                  <LiveDataBadge
                    live={lineage.graph.live}
                    source={lineage.graph.source ?? 'SageMaker ML Lineage'}
                    detail={lineage.graph.note ?? 'sagemaker:ListArtifacts + ListContexts + ListAssociations'}
                  />
                  <span
                    className="text-[9px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-medium cursor-help"
                    title={lineage.sources.map(s => `${s.live ? 'live' : 'unavailable'} — ${s.label}`).join('\n')}
                  >
                    {lineage.liveSourcesCount} of {lineage.totalSourcesCount} live source feeds
                  </span>
                </>
              )}
            </div>
            <p className="text-slate-500 mt-1 max-w-3xl">
              Real ML provenance from SageMaker Lineage — artifacts, contexts, and the associations AWS itself
              records between them. Guardrail protection is resolved per deployment from its own{' '}
              <code className="text-xs bg-slate-100 px-1 rounded">GUARDRAIL_ID</code>.
            </p>
          </div>
          <button
            onClick={lineage.refresh}
            className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1.5 shrink-0"
          >
            <Icon name="arrow-path" className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>

        {lineage.loading ? (
          <div className="flex items-center justify-center h-64">
            <div className="flex flex-col items-center gap-3">
              <div className="w-8 h-8 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
              <span className="text-sm text-slate-500">Loading lineage data...</span>
            </div>
          </div>
        ) : lineage.error ? (
          <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl">
            <p className="text-sm text-rose-700 flex items-center gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4" />
              {lineage.error}
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {/* ─── ML provenance graph (measured) ─── */}
            <div>
              <div className="flex items-center gap-2 mb-2">
                <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">ML Provenance Graph</h2>
                <LiveDataBadge live={lineage.graph.live} source="SageMaker Lineage" />
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <StatTile
                  label="Artifacts"
                  value={lineage.stats.artifacts}
                  tone="text-blue-600"
                  hint="Entities returned by sagemaker:ListArtifacts (datasets, images, model packages)."
                />
                <StatTile
                  label="Contexts"
                  value={lineage.stats.contexts}
                  tone="text-sky-600"
                  hint="Entities returned by sagemaker:ListContexts (endpoints, model groups)."
                />
                <StatTile
                  label="Associations"
                  value={lineage.stats.associations}
                  tone="text-violet-600"
                  hint="Edges returned by sagemaker:ListAssociations. These are AWS's own recorded relationships."
                />
                <StatTile
                  label="Reference-only nodes"
                  value={lineage.graph.referenceOnlyNodeCount}
                  tone="text-slate-600"
                  hint="Named by an association but not returned by ListArtifacts/ListContexts — chiefly trial components (training/processing job runs), which this endpoint does not enumerate."
                />
              </div>
            </div>

            {/* ─── Per-deployment guardrail protection (three states) ─── */}
            <div>
              <div className="flex items-center gap-2 mb-2">
                <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
                  Guardrail Protection (per deployment)
                </h2>
                {/* BOTH feeds, because this is a JOIN. It used to gate on the deployment
                    register alone, so an unreadable guardrail template store kept the
                    emerald pill while every binding under it silently failed to resolve. */}
                <LiveDataBadge
                  live={deploymentsLive && storeMeasured}
                  source="Deployments + guardrail templates"
                />
                {!storeMeasured && <NotMeasuredChip title={storeWhy} />}
              </div>
              {/* With no deployments there is nothing to break down, and four tiles each
                  reading 0 do not say that — they read as four separate failed
                  measurements, or as ignorance. The breakdown only earns its space once
                  there is a population to divide.

                  The collapsed line is itself gated on `deploymentsLive`. An earlier
                  version asserted "the deployment register is readable and holds no
                  entries" unconditionally, which contradicted the badge beside it the
                  moment the deployments feed was NOT live — a measured-zero claim written
                  under a Demo badge. Zero flows means "none" only when the register
                  actually answered; otherwise it means "unknown". */}
              {lineage.stats.totalFlows === 0 ? (
                <div className="bg-white rounded-xl border border-slate-200 px-5 py-4 flex items-start gap-3">
                  <Icon
                    name={deploymentsLive ? 'shield-check' : 'exclamation-triangle'}
                    className={`w-4 h-4 shrink-0 mt-0.5 ${deploymentsLive ? 'text-slate-400' : 'text-amber-500'}`}
                  />
                  <p className="text-sm text-slate-600">
                    {deploymentsLive ? (
                      <>
                        <span className="font-medium text-slate-800">No deployments to protect.</span>{' '}
                        The deployment register is readable and holds no entries, so there is no guardrail
                        coverage to report — protected, unprotected and unknown are all empty for want of a
                        population, not for want of a measurement.
                      </>
                    ) : (
                      <>
                        <span className="font-medium text-slate-800">Deployments could not be read.</span>{' '}
                        Guardrail coverage is unknown, not zero. No protected/unprotected split is shown,
                        because none was measured.
                      </>
                    )}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <StatTile label="Deployments" value={lineage.stats.totalFlows} />
                  {/* Protected and Unknown are NULL over an unreadable template store, and
                      the hint says which question went unanswered. Unprotected stands:
                      "names no GUARDRAIL_ID" is read off the deployment's own record, so it
                      is the one bucket the store cannot take away. The three therefore stop
                      summing to Deployments, which is the honest arithmetic — the remainder
                      is unaccounted because it was unmeasured. */}
                  <StatTile
                    label="Protected"
                    value={lineage.stats.protectedFlows}
                    tone="text-emerald-600"
                    hint={storeMeasured
                      ? 'GUARDRAIL_ID resolves to a known guardrail template.'
                      : `Withheld, not zero: resolving a GUARDRAIL_ID needs the guardrail template store. ${storeWhy}`}
                  />
                  <StatTile
                    label="Unprotected"
                    value={lineage.stats.unprotectedFlows}
                    tone="text-amber-600"
                    hint="No GUARDRAIL_ID at all. A measured absence, read off the deployment record — it does not depend on the guardrail template store."
                  />
                  <StatTile
                    label="Unknown"
                    value={lineage.stats.unknownProtectionFlows}
                    tone="text-slate-700"
                    hint={storeMeasured
                      ? 'A GUARDRAIL_ID is set but matches no known template. Something IS attached in AWS and its configuration is unreadable here, so neither protected nor unprotected is a measured claim.'
                      : `Withheld: over an unread template store every referencing deployment would land here, which would report an integrity defect nothing measured. ${storeWhy}`}
                  />
                </div>
              )}
            </div>

            {/* ─── Observed activity (aggregates, not a topology) ─── */}
            <div>
              <div className="flex items-center gap-2 mb-2">
                <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Observed Activity</h2>
                <LiveDataBadge
                  live={lineage.sources.some(s => s.key === 'invocation-telemetry' && s.live)}
                  source="CloudTrail + Bedrock invocation logs"
                />
              </div>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                <StatTile
                  label="AI callers"
                  value={lineage.stats.callers}
                  tone="text-indigo-600"
                  hint={
                    lineage.activity.callerWindowHours
                      ? `Distinct CloudTrail identities over the last ${lineage.activity.callerWindowHours}h.`
                      : 'Distinct CloudTrail identities calling Bedrock/SageMaker.'
                  }
                />
                <StatTile
                  label="Models invoked"
                  value={lineage.stats.models}
                  tone="text-violet-600"
                  hint="Distinct model ids in the Bedrock invocation logs."
                />
                <StatTile
                  label="Invocations"
                  value={lineage.stats.totalInvocations}
                  tone="text-blue-600"
                  hint={
                    lineage.activity.invocationWindowDays
                      ? `Bedrock model invocations over ${lineage.activity.invocationWindowDays} day(s).`
                      : 'Bedrock model invocations.'
                  }
                />
              </div>
            </div>

            {/* ─── Provenance associations (the real edges) ─── */}
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">Recorded Associations</h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Each row is one edge AWS recorded via <code className="bg-slate-100 px-1 rounded">ListAssociations</code>.
                    No edge on this page is inferred.
                  </p>
                </div>
                {lineage.graph.note && (
                  <span className="text-[10px] text-slate-400 max-w-sm text-right">{lineage.graph.note}</span>
                )}
              </div>

              {lineage.graph.edges.length === 0 ? (
                <div className="py-8 text-center">
                  <Icon name="share" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                  <div className="text-sm text-slate-500 mb-1">
                    {lineage.graph.live
                      ? 'No lineage associations in this account'
                      : 'SageMaker Lineage could not be read'}
                  </div>
                  <p className="text-xs text-slate-500 max-w-md mx-auto">
                    {lineage.graph.live
                      ? 'This is a live, measured empty graph. SageMaker records lineage when training jobs, model packages, and endpoints are created through SageMaker — not for Bedrock invocations.'
                      : 'The endpoint did not return a graph, so nothing is shown. No topology is synthesised in its place.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {lineage.graph.edges.map(edge => {
                    const src = nodesById.get(edge.sourceId);
                    const dst = nodesById.get(edge.destinationId);
                    if (!src || !dst) return null;
                    return (
                      <div
                        key={edge.id}
                        className="flex items-center gap-2 p-2 rounded-lg hover:bg-slate-50 border border-transparent hover:border-slate-100"
                      >
                        <NodeChip node={src} />
                        <div className="flex flex-col items-center shrink-0 px-1">
                          <span className="text-[9px] font-semibold text-slate-500 uppercase tracking-wide whitespace-nowrap">
                            {edge.associationType}
                          </span>
                          <Icon name="arrow-right" className="w-4 h-4 text-slate-300" />
                        </div>
                        <NodeChip node={dst} />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* ─── Entity inventory ─── */}
            {lineage.graph.nodes.length > 0 && (
              <div className="bg-white rounded-xl border border-slate-200 p-5">
                <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
                  <h3 className="text-sm font-semibold text-slate-900">Lineage Entities</h3>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      onClick={() => setKindFilter('all')}
                      className={`px-2.5 py-1 text-[10px] font-medium rounded-lg transition-colors ${
                        kindFilter === 'all' ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      All {lineage.graph.nodes.length}
                    </button>
                    {kindCounts.map(([kind, count]) => (
                      <button
                        key={kind}
                        onClick={() => setKindFilter(kind)}
                        className={`px-2.5 py-1 text-[10px] font-medium rounded-lg transition-colors inline-flex items-center gap-1 ${
                          kindFilter === kind
                            ? 'bg-blue-100 text-blue-700'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                      >
                        <Icon name={KIND_STYLE[kind].icon} className="w-3 h-3" />
                        {KIND_STYLE[kind].label} {count}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500 border-b border-slate-200">
                        <th scope="col" className="pb-2 font-medium">Entity</th>
                        <th scope="col" className="pb-2 font-medium">Type</th>
                        <th scope="col" className="pb-2 font-medium">Source URI</th>
                        <th scope="col" className="pb-2 font-medium">Created</th>
                        <th scope="col" className="pb-2 font-medium">Provenance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleNodes.map(node => (
                        <tr key={node.id} className="border-b border-slate-100">
                          <td className="py-2.5">
                            <div className="flex items-center gap-1.5">
                              <Icon
                                name={KIND_STYLE[node.kind].icon}
                                className={`w-3.5 h-3.5 shrink-0 ${KIND_STYLE[node.kind].text}`}
                              />
                              <span className="font-medium text-slate-800 truncate max-w-xs" title={node.arn}>
                                {node.label}
                              </span>
                            </div>
                          </td>
                          <td className="py-2.5 text-slate-600">{node.entityType}</td>
                          <td className="py-2.5 text-slate-500 font-mono text-[10px] truncate max-w-md" title={node.sourceUri ?? ''}>
                            {node.sourceUri ?? '—'}
                          </td>
                          <td className="py-2.5 text-slate-500">
                            {node.createdAt ? new Date(node.createdAt).toLocaleDateString() : '—'}
                          </td>
                          <td className="py-2.5">
                            {node.referenceOnly ? (
                              <span
                                className="px-2 py-0.5 rounded-full text-[9px] font-semibold bg-slate-200 text-slate-700 cursor-help"
                                title="Named by an association but not returned by ListArtifacts/ListContexts. Its type comes from the association record itself."
                              >
                                Reference only
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[9px] font-semibold bg-emerald-100 text-emerald-700">
                                Enumerated
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* ─── Guardrail protection detail ─── */}
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">Guardrail Binding by Deployment</h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Resolved from each deployment's own{' '}
                    <code className="bg-slate-100 px-1 rounded">GUARDRAIL_ID</code> parameter. Guardrail existence
                    elsewhere in the account grants a deployment nothing.
                  </p>
                </div>
              </div>

              {lineage.flows.length === 0 ? (
                <div className="py-8 text-center">
                  <Icon name="rocket-launch" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                  <div className="text-sm text-slate-500 mb-1">
                    {lineage.sources.some(s => s.key === 'deployments' && s.live)
                      ? 'No agent deployments in this account'
                      : 'Deployments could not be read'}
                  </div>
                  <p className="text-xs text-slate-500 max-w-md mx-auto">
                    {lineage.sources.some(s => s.key === 'deployments' && s.live)
                      ? 'A measured zero: the deployment store was read successfully and is empty, so there is no guardrail binding to report.'
                      : 'Protection cannot be reported without the deployment records that name each guardrail.'}
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500 border-b border-slate-200">
                        <th scope="col" className="pb-2 font-medium">Deployment</th>
                        <th scope="col" className="pb-2 font-medium">Protection</th>
                        <th scope="col" className="pb-2 font-medium">Bound guardrail</th>
                        <th scope="col" className="pb-2 font-medium">PII types</th>
                        <th scope="col" className="pb-2 font-medium">Content filters</th>
                        <th scope="col" className="pb-2 font-medium">Region</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lineage.flows.map(flow => (
                        <FlowRow
                          key={flow.deploymentId}
                          flow={flow}
                          storeMeasured={storeMeasured}
                          storeWhy={storeWhy}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* ─── Observed activity detail ─── */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white rounded-xl border border-slate-200 p-5">
                <div className="flex items-center gap-2 mb-1">
                  <h3 className="text-sm font-semibold text-slate-900">AI Callers (CloudTrail)</h3>
                  <LiveDataBadge
                    live={lineage.sources.some(s => s.key === 'cloudtrail-callers' && s.live)}
                    source="CloudTrail"
                  />
                </div>
                <p className="text-xs text-slate-500 mb-3">
                  {lineage.activity.callersNote ?? 'Identities that called Bedrock or SageMaker.'}
                </p>
                {lineage.activity.callers === null ? (
                  <p className="text-xs text-slate-500 py-4 text-center">
                    CloudTrail feed unavailable — no caller count is shown rather than a zero.
                  </p>
                ) : lineage.activity.callers.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">No AI callers in the observed window.</p>
                ) : (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500 border-b border-slate-200">
                        <th scope="col" className="pb-2 font-medium">Identity</th>
                        <th scope="col" className="pb-2 font-medium">Events</th>
                        <th scope="col" className="pb-2 font-medium">Services</th>
                        <th scope="col" className="pb-2 font-medium">Last seen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lineage.activity.callers.map(caller => (
                        <tr key={caller.identity} className="border-b border-slate-100">
                          <td className="py-2 font-medium text-slate-800">
                            <div className="flex items-center gap-1.5">
                              <Icon name="finger-print" className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                              <span className="truncate max-w-[10rem]" title={caller.topActions.join(', ')}>
                                {caller.identity}
                              </span>
                            </div>
                          </td>
                          {/* `event_count`, not an even division of the fleet total. */}
                          <td className="py-2 font-mono text-slate-700">
                            <Measured value={caller.eventCount} />
                          </td>
                          <td className="py-2 text-slate-500">{caller.sources.join(', ') || '—'}</td>
                          <td className="py-2 text-slate-500">
                            {caller.lastSeen ? new Date(caller.lastSeen).toLocaleString() : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="bg-white rounded-xl border border-slate-200 p-5">
                <div className="flex items-center gap-2 mb-1">
                  <h3 className="text-sm font-semibold text-slate-900">Models Invoked (Bedrock)</h3>
                  <LiveDataBadge
                    live={lineage.sources.some(s => s.key === 'invocation-telemetry' && s.live)}
                    source="Bedrock invocation logs"
                  />
                </div>
                <p className="text-xs text-slate-500 mb-3">
                  {lineage.activity.invocationsNote ?? 'Model invocation counts from Bedrock model-invocation logs.'}
                </p>
                {lineage.activity.models === null ? (
                  <p className="text-xs text-slate-500 py-4 text-center">
                    Invocation telemetry unavailable — no counts are shown rather than zeros.
                  </p>
                ) : lineage.activity.models.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">No model invocations in the window.</p>
                ) : (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500 border-b border-slate-200">
                        <th scope="col" className="pb-2 font-medium">Model</th>
                        <th scope="col" className="pb-2 font-medium">Calls</th>
                        <th scope="col" className="pb-2 font-medium">Guardrail intervened</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lineage.activity.models.map(model => (
                        <tr key={model.modelId} className="border-b border-slate-100">
                          <td className="py-2 font-medium text-slate-800">
                            <div className="flex items-center gap-1.5">
                              <Icon name="sparkles" className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                              {/* The real `model_id`. This cell used to render the array INDEX. */}
                              <span className="truncate max-w-[14rem]" title={model.modelId}>
                                {model.modelId}
                              </span>
                            </div>
                          </td>
                          <td className="py-2 font-mono text-slate-700">
                            <Measured value={model.calls} />
                          </td>
                          <td className="py-2 font-mono text-slate-700">
                            <Measured value={model.guardrailIntervened} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {/* ─── The one thing the real graph cannot cover ─── */}
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-2">
                <h3 className="text-sm font-semibold text-slate-900">Runtime Request Lineage</h3>
                <MockDataBadge integration={RUNTIME_LINEAGE_INTEGRATION} />
              </div>
              <p className="text-xs text-slate-600 max-w-3xl">
                Not available, and deliberately not approximated. SageMaker Lineage models ML{' '}
                <strong>build and deploy</strong> provenance — datasets, container images, model packages, endpoint
                and model-group contexts. It has no per-request entity and no guardrail entity, so it cannot say which
                caller's request reached which model through which guardrail.
              </p>
              <p className="text-xs text-slate-600 max-w-3xl mt-2">
                This page previously filled that gap by pairing CloudTrail callers, deployments, guardrails and models
                by modulo index. Those edges were invented, so they are gone. Per-request lineage needs{' '}
                {RUNTIME_LINEAGE_INTEGRATION}, or end-to-end trace propagation across the invocation path.
              </p>
            </div>

            {/* ─── Feed provenance ─── */}
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <h3 className="text-sm font-semibold text-slate-900 mb-3">Source Feeds</h3>
              <ul className="space-y-1.5">
                {lineage.sources.map(source => (
                  <li key={source.key} className="flex items-start gap-2 text-xs">
                    <Icon
                      name={source.live ? 'check-circle' : 'x-circle'}
                      className={`w-4 h-4 shrink-0 mt-px ${source.live ? 'text-emerald-500' : 'text-slate-300'}`}
                    />
                    <div className="min-w-0">
                      <span className={source.live ? 'text-slate-800' : 'text-slate-400'}>{source.label}</span>
                      {source.note && <div className="text-[10px] text-slate-400">{source.note}</div>}
                    </div>
                  </li>
                ))}
              </ul>
              <p className="text-[10px] text-slate-400 mt-3">
                A feed counts as live when it was read successfully, including when it returned nothing — zero rows
                from a successful read is a measurement of zero, not a missing feed. Guardrail templates additionally
                require the store behind that read to be reachable: a 200 carrying an empty list from a table the
                service could not read is not a measurement of zero.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
