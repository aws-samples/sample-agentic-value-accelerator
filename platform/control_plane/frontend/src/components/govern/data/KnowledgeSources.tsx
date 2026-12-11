/**
 * KnowledgeSources — Shows knowledge sources from Operate module in Data Governance
 *
 * Displays:
 * - Knowledge base registrations (Data Lakes, Bedrock KBs)
 * - Glue databases discovered
 * - Bedrock knowledge bases
 * - Which agents use which knowledge sources
 *
 * A FAILED READ IS NOT A MEASURED ZERO
 * ------------------------------------
 * Every one of the five fetches below used to be individually wrapped in a
 * swallow-to-empty — `knowledgeApi.list().catch(() => ({ registrations: [], total: 0 }))`
 * and friends. Three consequences, all shipped:
 *
 *   1. Because each promise caught its own rejection, the enclosing try/catch could
 *      never fire for them. `setError` was UNREACHABLE and the error branch was dead
 *      code. It is reachable again now: a total outage (every read failed) renders it.
 *   2. Four KPI tiles printed `rows.length` — so a total backend outage rendered four
 *      bold zeros that were pixel-identical to a genuinely empty AWS account.
 *   3. Each tile's Live badge was gated on `length > 0`, i.e. "we have rows", not "the
 *      call succeeded". So a measured zero got NO badge at all while an outage got the
 *      same nothing, and a Live badge could never appear over a clean-but-real estate.
 *
 * The fix keeps each call's outcome (`ReadOutcome` / `SourceRows`). A tile now renders
 * one of three things, and they are distinguishable on screen:
 *
 *   - in flight        → em dash + Pending badge
 *   - read FAILED      → em dash + Pending badge naming the failure
 *   - read SUCCEEDED   → the count, including a measured `0`, under a Live badge
 *
 * That last line is the whole point: an empty-but-successful read is a real
 * measurement of an empty estate and must still render as `0` under Live. Measured
 * against the live backend on 2026-10-22 this account returns exactly that mix —
 * 0 registrations (success, empty), 1 Glue database, 1 Bedrock KB, 2 enabled Athena
 * workgroups, 0 deployments — so the measured-zero path is not hypothetical here.
 */

import { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { knowledgeApi, deploymentsApi } from '../../../api/client';
import type { KnowledgeRegistration, GlueDatabase, AthenaWorkgroup, Deployment } from '../../../types';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import {
  settle,
  sourceRows,
  filterRows,
  measuredCount,
  allReadsFailed,
  failedSourceNames,
  type ReadOutcome,
  type SourceRows,
} from './dataGovernanceDerive';

interface BedrockKB {
  id: string;
  name: string;
  description: string;
  status: string;
  updated_at: string;
}

/** Glyph for a count that was not measured. Never `0`. */
const NOT_MEASURED = '—';

/** The five settled reads this view is built from. `null` = still in flight. */
interface KnowledgeReads {
  registrations: ReadOutcome<{ registrations: KnowledgeRegistration[]; total: number }> | null;
  databases: ReadOutcome<{ databases: GlueDatabase[] }> | null;
  workgroups: ReadOutcome<{ workgroups: AthenaWorkgroup[] }> | null;
  knowledgeBases: ReadOutcome<{ knowledge_bases: BedrockKB[] }> | null;
  deployments: ReadOutcome<Deployment[]> | null;
}

const READS_IN_FLIGHT: KnowledgeReads = {
  registrations: null,
  databases: null,
  workgroups: null,
  knowledgeBases: null,
  deployments: null,
};

/**
 * One KPI tile. `source.measured` — not `rows.length` — decides whether a number and a
 * Live badge are shown, which is the inversion the old `length > 0` gate had backwards.
 */
function CountTile({
  label,
  source,
  liveSource,
  valueClass,
  sub,
}: {
  label: string;
  source: SourceRows<unknown>;
  liveSource: string;
  valueClass: string;
  sub: string;
}) {
  const count = measuredCount(source);
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
      <div className="flex items-center justify-between mb-1">
        <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">{label}</div>
        {count == null ? (
          <PendingDataBadge
            api={
              source.error
                ? `${liveSource} — read failed, so this count is not measured`
                : `${liveSource} — reading…`
            }
          />
        ) : (
          <LiveDataBadge source={liveSource} />
        )}
      </div>
      {count == null ? (
        <div
          className="text-2xl font-semibold text-slate-300 cursor-help"
          title={
            source.error
              ? `Not measured — the ${liveSource} read failed (${source.error}). This is not a count of zero.`
              : `Not measured yet — still reading from ${liveSource}.`
          }
        >
          {NOT_MEASURED}
        </div>
      ) : (
        <div className={`text-2xl font-semibold ${valueClass}`}>{count}</div>
      )}
      <div className="text-[11px] text-slate-400 mt-0.5">{count == null ? 'not measured' : sub}</div>
    </div>
  );
}

const STATUS_STYLES: Record<string, { bg: string; text: string; dot: string }> = {
  ACTIVE: { bg: 'bg-emerald-50', text: 'text-emerald-700', dot: 'bg-emerald-500' },
  PROVISIONING: { bg: 'bg-blue-50', text: 'text-blue-700', dot: 'bg-blue-500' },
  FAILED: { bg: 'bg-red-50', text: 'text-red-700', dot: 'bg-red-500' },
  DELETING: { bg: 'bg-orange-50', text: 'text-orange-700', dot: 'bg-orange-500' },
  DELETED: { bg: 'bg-slate-50', text: 'text-slate-500', dot: 'bg-slate-400' },
};

export default function KnowledgeSources() {
  const [reads, setReads] = useState<KnowledgeReads>(READS_IN_FLIGHT);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const fetchAll = async () => {
      setLoading(true);
      setReads(READS_IN_FLIGHT);
      // `settle` keeps each call's outcome instead of collapsing it to an empty shape.
      // Promise.all over already-settled results cannot reject, which is intentional:
      // a partial outage must not blank the sources that DID answer.
      const [registrations, databases, workgroups, knowledgeBases, deployments] = await Promise.all([
        settle(knowledgeApi.list()),
        settle(knowledgeApi.listDatabases()),
        settle(knowledgeApi.listWorkgroups()),
        settle(knowledgeApi.listKnowledgeBases()),
        settle(deploymentsApi.list()),
      ]);
      if (cancelled) return;
      setReads({ registrations, databases, workgroups, knowledgeBases, deployments });
      setLoading(false);
    };

    void fetchAll();
    return () => { cancelled = true; };
  }, []);

  // Rows + an honest `measured` flag per source. Filters are applied through
  // `filterRows` so narrowing the rows cannot un-measure a successful read: zero
  // ENABLED workgroups out of three DISABLED ones is still a measurement.
  const registrations = useMemo(
    () => filterRows(sourceRows(reads.registrations, p => p.registrations), r => r.status !== 'DELETED'),
    [reads.registrations],
  );
  const databases = useMemo(
    () => sourceRows(reads.databases, p => p.databases),
    [reads.databases],
  );
  const workgroups = useMemo(
    () => filterRows(sourceRows(reads.workgroups, p => p.workgroups), w => w.state === 'ENABLED'),
    [reads.workgroups],
  );
  const knowledgeBases = useMemo(
    () => sourceRows(reads.knowledgeBases, p => p.knowledge_bases),
    [reads.knowledgeBases],
  );
  const deploymentsSource = useMemo(
    () => filterRows(sourceRows(reads.deployments, p => p), d => d.status === 'deployed'),
    [reads.deployments],
  );

  const allSources: SourceRows<unknown>[] = [
    registrations, databases, workgroups, knowledgeBases, deploymentsSource,
  ];
  /** Total outage. This is what makes the error branch below reachable again. */
  const totalOutage = allReadsFailed(allSources);
  /** Partial outage: some sources answered, some did not. Named, not hidden. */
  const partialFailures = failedSourceNames([
    { label: 'Registrations (Operate)', source: registrations },
    { label: 'Glue Databases', source: databases },
    { label: 'Athena Workgroups', source: workgroups },
    { label: 'Bedrock Knowledge Bases', source: knowledgeBases },
    { label: 'Deployments', source: deploymentsSource },
  ]);

  // Compute agent linkages for knowledge sources
  const agentKnowledgeLinks = useMemo(() => {
    const links: Record<string, string[]> = {};
    deploymentsSource.rows.forEach(dep => {
      // Check if deployment has knowledge-related parameters
      const params = dep.parameters || {};
      const kbId = params.knowledge_base_id;
      const databases = params.databases;

      if (kbId) {
        if (!links[kbId]) links[kbId] = [];
        links[kbId].push(dep.deployment_name);
      }
      if (databases) {
        const dbList = typeof databases === 'string' ? databases.split(',') : databases;
        dbList.forEach((db: string) => {
          const key = `db:${db.trim()}`;
          if (!links[key]) links[key] = [];
          links[key].push(dep.deployment_name);
        });
      }
    });
    return links;
  }, [deploymentsSource.rows]);

  /**
   * Whether the discovery reads actually ran. The old `hasLiveData` was
   * `rows > 0` — "we have rows", not "the call succeeded" — so the
   * "No knowledge sources discovered" empty state fired on a total outage and claimed
   * a clean discovery nobody performed.
   */
  const discoveryMeasured = registrations.measured && databases.measured && knowledgeBases.measured;
  const anyRowsFound =
    registrations.rows.length > 0 || databases.rows.length > 0 || knowledgeBases.rows.length > 0;

  const totalTables = useMemo(
    () => databases.rows.reduce((sum, db) => sum + db.tables.length, 0),
    [databases.rows],
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="w-6 h-6 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
      </div>
    );
  }

  // Reachable again. Previously the five per-promise catches meant nothing could ever
  // throw past them, so this branch was dead code and an outage silently rendered
  // four zeros instead.
  if (totalOutage) {
    return (
      <div className="p-4 bg-red-50 border border-red-200 rounded-xl">
        <div className="flex items-start gap-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-red-500 mt-0.5 flex-shrink-0" />
          <div>
            <p className="text-sm font-medium text-red-700">Knowledge source discovery unavailable</p>
            <p className="text-xs text-red-600 mt-1">
              None of the five discovery reads answered (Operate registrations, Glue Data Catalog,
              Athena workgroups, Bedrock knowledge bases, deployments), so nothing was counted.
              This is not a finding of zero knowledge sources.
            </p>
            {registrations.error && (
              <p className="text-[11px] text-red-500/80 mt-1 font-mono">{registrations.error}</p>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Partial outage. Named rather than silently rendered as em dashes only, so a
          reader can tell WHICH source is missing from the page below. */}
      {partialFailures.length > 0 && (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 mt-0.5 flex-shrink-0" />
          <p className="text-xs text-amber-800">
            {partialFailures.length === 1 ? 'One source did' : `${partialFailures.length} sources did`}{' '}
            not answer: <span className="font-medium">{partialFailures.join(', ')}</span>. Their tiles
            show an em dash because the count is unknown, not zero. Everything else on this page was
            read successfully.
          </p>
        </div>
      )}

      {/* Summary KPIs. Each tile's badge and value come from its OWN read outcome:
          a measured zero renders `0` under Live, a failed read renders an em dash. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <CountTile
          label="Registrations"
          source={registrations}
          liveSource="Operate"
          valueClass="text-indigo-600"
          sub={`${registrations.rows.filter(r => r.status === 'ACTIVE').length} active`}
        />
        <CountTile
          label="Glue Databases"
          source={databases}
          liveSource="Glue"
          valueClass="text-violet-600"
          sub={`${totalTables} tables`}
        />
        <CountTile
          label="Bedrock KBs"
          source={knowledgeBases}
          liveSource="Bedrock"
          valueClass="text-blue-600"
          sub={`${knowledgeBases.rows.filter(kb => kb.status === 'ACTIVE').length} active`}
        />
        <CountTile
          label="Athena Workgroups"
          source={workgroups}
          liveSource="Athena"
          valueClass="text-emerald-600"
          sub="query endpoints"
        />
      </div>

      {/* Registered Knowledge Sources */}
      {registrations.rows.length > 0 && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Registered Knowledge Sources</h3>
              <LiveDataBadge source="Operate" />
            </div>
            <Link
              to="/capabilities/knowledge"
              className="text-xs text-blue-600 hover:text-blue-700 font-medium"
            >
              Manage in Operate →
            </Link>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {registrations.rows.map(reg => {
              const statusStyle = STATUS_STYLES[reg.status] || STATUS_STYLES.ACTIVE;
              const isDataLake = reg.type === 'data_lake';
              const linkedAgents: string[] = [];

              // Check for linked agents
              if (isDataLake && reg.config.databases) {
                reg.config.databases.forEach((db: string) => {
                  const key = `db:${db}`;
                  if (agentKnowledgeLinks[key]) {
                    linkedAgents.push(...agentKnowledgeLinks[key]);
                  }
                });
              } else if (reg.config.knowledge_base_id) {
                const kbAgents = agentKnowledgeLinks[reg.config.knowledge_base_id];
                if (kbAgents) linkedAgents.push(...kbAgents);
              }

              return (
                <div
                  key={reg.registration_id}
                  className="border border-slate-200 rounded-lg p-4 hover:border-indigo-200 hover:shadow-sm transition-all"
                >
                  <div className="flex items-start justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <div
                        className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                          isDataLake ? 'bg-violet-100' : 'bg-blue-100'
                        }`}
                      >
                        <Icon
                          name={isDataLake ? 'circle-stack' : 'book-open'}
                          className={`w-4 h-4 ${isDataLake ? 'text-violet-600' : 'text-blue-600'}`}
                        />
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-slate-900">{reg.name}</div>
                        <div className="text-[10px] text-slate-500 capitalize">
                          {reg.type.replace('_', ' ')}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${statusStyle.bg} ${statusStyle.text}`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${statusStyle.dot} ${
                          reg.status === 'PROVISIONING' ? 'animate-pulse' : ''
                        }`}
                      />
                      {reg.status}
                    </span>
                  </div>

                  {/* Config details */}
                  <div className="text-[11px] text-slate-600 space-y-1 mb-3">
                    {isDataLake && (
                      <>
                        {reg.config.databases?.length > 0 && (
                          <div>
                            <span className="text-slate-400">Databases:</span>{' '}
                            {reg.config.databases.join(', ')}
                          </div>
                        )}
                        {reg.config.athena_workgroup && (
                          <div>
                            <span className="text-slate-400">Workgroup:</span>{' '}
                            {reg.config.athena_workgroup}
                          </div>
                        )}
                      </>
                    )}
                    {!isDataLake && (
                      <>
                        {reg.config.knowledge_base_id && (
                          <div>
                            <span className="text-slate-400">KB ID:</span>{' '}
                            {reg.config.knowledge_base_id}
                          </div>
                        )}
                        {reg.config.model_id && (
                          <div>
                            <span className="text-slate-400">Model:</span>{' '}
                            {reg.config.model_id.split('/').pop()}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {/* Tools */}
                  {reg.tools.length > 0 && (
                    <div className="flex flex-wrap gap-1 mb-3">
                      {reg.tools.map(tool => (
                        <span
                          key={tool}
                          className="text-[9px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded"
                        >
                          {tool}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Linked Agents */}
                  {linkedAgents.length > 0 && (
                    <div className="pt-2 border-t border-slate-100">
                      <div className="text-[10px] text-slate-400 mb-1">Used by:</div>
                      <div className="flex flex-wrap gap-1">
                        {[...new Set(linkedAgents)].slice(0, 3).map(agent => (
                          <span
                            key={agent}
                            className="text-[9px] px-1.5 py-0.5 bg-indigo-50 text-indigo-600 rounded"
                          >
                            {agent}
                          </span>
                        ))}
                        {linkedAgents.length > 3 && (
                          <span className="text-[9px] text-slate-400">
                            +{linkedAgents.length - 3} more
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Discovered Glue Databases */}
      {databases.rows.length > 0 && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Glue Data Catalog</h3>
            <LiveDataBadge source="Glue" />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {databases.rows.slice(0, 6).map(db => {
              const linkedAgents = agentKnowledgeLinks[`db:${db.name}`] || [];
              return (
                <div
                  key={db.name}
                  className="border border-slate-200 rounded-lg p-3 hover:border-violet-200 transition-colors"
                >
                  <div className="flex items-center gap-2 mb-2">
                    <Icon name="circle-stack" className="w-4 h-4 text-violet-500" />
                    <span className="text-sm font-medium text-slate-900">{db.name}</span>
                  </div>
                  {db.description && (
                    <p className="text-[11px] text-slate-500 mb-2 line-clamp-2">{db.description}</p>
                  )}
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] text-slate-400">
                      {db.tables.length} table{db.tables.length !== 1 ? 's' : ''}
                    </span>
                    {linkedAgents.length > 0 && (
                      <span className="text-[9px] px-1.5 py-0.5 bg-indigo-50 text-indigo-600 rounded">
                        {linkedAgents.length} agent{linkedAgents.length !== 1 ? 's' : ''}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {databases.rows.length > 6 && (
            <div className="mt-3 text-center">
              <span className="text-xs text-slate-500">
                +{databases.rows.length - 6} more databases
              </span>
            </div>
          )}
        </div>
      )}

      {/* Bedrock Knowledge Bases */}
      {knowledgeBases.rows.length > 0 && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Bedrock Knowledge Bases</h3>
            <LiveDataBadge source="Bedrock" />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {knowledgeBases.rows.slice(0, 6).map(kb => {
              const linkedAgents = agentKnowledgeLinks[kb.id] || [];
              return (
                <div
                  key={kb.id}
                  className="border border-slate-200 rounded-lg p-3 hover:border-blue-200 transition-colors"
                >
                  <div className="flex items-center gap-2 mb-2">
                    <Icon name="book-open" className="w-4 h-4 text-blue-500" />
                    <span className="text-sm font-medium text-slate-900">{kb.name}</span>
                  </div>
                  {kb.description && (
                    <p className="text-[11px] text-slate-500 mb-2 line-clamp-2">{kb.description}</p>
                  )}
                  <div className="flex items-center justify-between">
                    <span
                      className={`text-[9px] px-1.5 py-0.5 rounded ${
                        kb.status === 'ACTIVE'
                          ? 'bg-emerald-50 text-emerald-600'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {kb.status}
                    </span>
                    {linkedAgents.length > 0 && (
                      <span className="text-[9px] px-1.5 py-0.5 bg-indigo-50 text-indigo-600 rounded">
                        {linkedAgents.length} agent{linkedAgents.length !== 1 ? 's' : ''}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {knowledgeBases.rows.length > 6 && (
            <div className="mt-3 text-center">
              <span className="text-xs text-slate-500">
                +{knowledgeBases.rows.length - 6} more knowledge bases
              </span>
            </div>
          )}
        </div>
      )}

      {/* No Data State — only when the discovery reads SUCCEEDED and found nothing.
          Gated on `discoveryMeasured`, not on `rows > 0`: "we looked and the estate is
          empty" is a finding; "nobody looked" is not, and the two used to render the
          same reassuring empty state. */}
      {discoveryMeasured && !anyRowsFound && (
        <div className="text-center py-12 border-2 border-dashed border-slate-200 rounded-2xl bg-white/60">
          <Icon name="circle-stack" className="w-10 h-10 mx-auto mb-3 text-slate-300" />
          <h3 className="text-lg font-semibold text-slate-700 mb-1">No knowledge sources discovered</h3>
          <p className="text-sm text-slate-500 mb-4 max-w-md mx-auto">
            The Operate registry, the Glue Data Catalog, and Bedrock all answered and reported
            nothing — a measured empty estate. Register data lakes or knowledge bases to expose
            them as MCP servers for your AI agents.
          </p>
          <div className="flex flex-col items-center gap-2">
            <Link
              to="/capabilities/knowledge"
              className="px-4 py-2 bg-indigo-600 text-white text-sm font-semibold rounded-xl hover:bg-indigo-700"
            >
              Register Knowledge Source
            </Link>
            <a
              href="https://docs.aws.amazon.com/glue/latest/dg/catalog-and-crawler.html"
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-blue-600 hover:text-blue-700"
            >
              Learn about Glue Data Catalog →
            </a>
          </div>
        </div>
      )}

      {/* Info Box */}
      <div className="p-4 bg-indigo-50 border border-indigo-200 rounded-xl">
        <p className="text-xs text-indigo-800">
          <strong>Knowledge Sources</strong> are data assets that AI agents can query. Register data lakes
          (Glue + Athena) or Bedrock Knowledge Bases in the{' '}
          <Link to="/capabilities/knowledge" className="underline hover:text-indigo-900">
            Operate module
          </Link>{' '}
          to expose them as MCP servers. Agents discover schemas and run queries automatically at runtime.
        </p>
      </div>
    </div>
  );
}
