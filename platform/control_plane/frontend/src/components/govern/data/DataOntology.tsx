/**
 * DataOntology — Enterprise ontology management for AI agents
 * Decision-centric semantic layer integrated with AVA platform
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { useDataGovernance, useCasePanelState } from './useDataGovernance';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { tooltipStyle } from './dataGovernanceData';
import StatCard from '../StatCard';
import { Icon, type IconName } from '../icons';
import { knowledgeApi } from '../../../api/client';
import type { GlueDatabase } from '../../../types';

/**
 * Illustrative reference ontology. These four entities, their properties and their
 * links are INVENTED — they are a worked example of what an ontology looks like, not
 * a read of this account. Everything derived from them is badged Demo, and the moment
 * a real Glue Data Catalog read succeeds the page switches to the measured model
 * below rather than blending the two.
 */
const SEED_OBJECT_TYPES = [
  { name: 'Customer', properties: ['id', 'name', 'segment', 'lifetime_value'], links: ['places → Order', 'assigned → Account Manager'] },
  { name: 'Order', properties: ['id', 'date', 'total', 'status'], links: ['contains → Product', 'placed_by → Customer'] },
  { name: 'Product', properties: ['sku', 'name', 'category', 'price'], links: ['part_of → Order', 'supplied_by → Vendor'] },
  { name: 'Agent', properties: ['id', 'type', 'capabilities', 'status'], links: ['accesses → Data Source', 'governed_by → Policy'] },
];

/**
 * Result of the "Import from Glue Catalog" action.
 *
 * `idle` is NOT the same state as `loaded` with zero databases, and neither is the
 * same as `error`. The three render differently on purpose: an account that has never
 * been read, an account with a genuinely empty catalog, and an account whose catalog
 * could not be read are three different claims, and collapsing them is how a page
 * ends up implying a measured zero it never measured.
 */
type GlueImport =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'loaded'; databases: GlueDatabase[] };

const AGENT_CAPABILITIES: { name: string; description: string; icon: IconName; color: string }[] = [
  { name: 'Query', description: 'Navigate and retrieve data across the ontology', icon: 'magnifying-glass', color: 'blue' },
  { name: 'Recommend', description: 'Surface solutions based on semantic relationships', icon: 'light-bulb', color: 'amber' },
  { name: 'Stage', description: 'Propose decisions in sandboxed scenarios', icon: 'viewfinder-circle', color: 'violet' },
  { name: 'Act', description: 'Execute within defined governance boundaries', icon: 'bolt', color: 'emerald' },
];

export default function DataOntology() {
  const dg = useDataGovernance();
  // One decision for the Connected Use Cases panel: loading / unreadable / empty / rows.
  // The badge and the body both read it, so they cannot disagree about whether a zero
  // was measured — and "still reading" cannot be rendered as "could not read".
  const useCases = useCasePanelState(dg.loading, dg.sourcesLoaded.useCases, dg.useCaseRequirements.length);
  /**
   * ONE sentence for why a guardrail-derived tile is withheld, built once so the two tiles
   * that can withhold cannot disagree about the reason. `templateStore.note` passes
   * through VERBATIM — it is the backend's own sentence and names the table and the region
   * searched. The fallback names NO cause.
   */
  const guardrailWhy = dg.templateStore.note
    ?? 'The guardrail template read has not answered, so there is no count to report.';
  const [toast, setToast] = useState<string | null>(null);
  const [glue, setGlue] = useState<GlueImport>({ status: 'idle' });

  const flashToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2800);
  };

  /**
   * Reads the Glue Data Catalog for real. `GET /api/v1/knowledge/glue/databases`
   * returns every database with its table list; it raises 500 on any boto3 failure,
   * so a thrown error here is genuinely "could not read", distinct from "read fine,
   * found nothing".
   */
  const importFromGlue = async () => {
    setGlue({ status: 'loading' });
    try {
      const data = await knowledgeApi.listDatabases();
      const databases = data.databases ?? [];
      setGlue({ status: 'loaded', databases });
      const tables = databases.reduce((n, db) => n + db.tables.length, 0);
      flashToast(
        databases.length === 0
          ? 'Glue Data Catalog read succeeded — no databases exist in this region'
          : `Imported ${databases.length} database${databases.length === 1 ? '' : 's'} / ${tables} table${tables === 1 ? '' : 's'} from the Glue Data Catalog`,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Glue Data Catalog read failed';
      setGlue({ status: 'error', message });
      flashToast(`Glue Catalog import failed — ${message}`);
    }
  };

  // Deployments whose guardrail reference resolves to no known template. Their protection
  // is UNKNOWN, so the "Agents Using Ontology" section discloses them rather than letting
  // a null PII set render as a zero.
  const unresolvedAgents = dg.agentProfiles.filter(a => a.danglingGuardrailId).length;

  /**
   * Object types measured from the Glue catalog: one per table. A Glue table IS an
   * object type in ontology terms — it is the thing instances of which exist.
   *
   * There is deliberately no `properties` field here. `GET /knowledge/glue/databases`
   * models a table as `{ name, table_type }` only (see `GlueTable` in types/index.ts);
   * it carries no column list, so per-object properties are NOT AVAILABLE from this
   * endpoint. The KPI row renders them as "—", never as 0 — this page has no way to
   * tell an object with no columns from an object whose columns it cannot see.
   */
  const glueObjects =
    glue.status === 'loaded'
      ? glue.databases.flatMap(db =>
          db.tables.map(t => ({ database: db.name, name: t.name, tableType: t.table_type })),
        )
      : [];

  const glueDatabaseCount = glue.status === 'loaded' ? glue.databases.length : 0;
  /** True only once a real read returned at least one table. Gates every Live badge. */
  const glueMeasured = glue.status === 'loaded' && glueObjects.length > 0;

  // Seeded reference-model metrics. Only rendered (and only badged Demo) while no
  // measured catalog is in hand.
  const seedObjects = SEED_OBJECT_TYPES.length;
  const seedProperties = SEED_OBJECT_TYPES.reduce((acc, o) => acc + o.properties.length, 0);
  const seedLinks = SEED_OBJECT_TYPES.reduce((acc, o) => acc + o.links.length, 0);

  /**
   * Chart data. In measured mode the only genuinely countable quantity is tables per
   * database, so that is what the chart shows — it does not re-plot "properties" and
   * "links" series that the Glue payload cannot support.
   */
  const seedChartData = SEED_OBJECT_TYPES.map(o => ({
    name: o.name,
    properties: o.properties.length,
    links: o.links.length,
  }));
  const glueChartData =
    glue.status === 'loaded' ? glue.databases.map(db => ({ name: db.name, tables: db.tables.length })) : [];

  /** "—" for a value this page cannot measure. Visually distinct from a real 0. */
  const notMeasured = <span className="text-slate-300">—</span>;

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <Link to="/govern/data" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
          ← Data Governance
        </Link>

        <div className="flex items-end justify-between mt-3 mb-8">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Data Ontology</h1>
              <span className="text-[9px] px-2 py-1 rounded bg-indigo-100 text-indigo-700 font-medium">Semantic Layer</span>
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              Build a decision-centric model of your enterprise. Define Objects, Properties, Links, and Actions that enable human-agent teaming.
            </p>
          </div>
        </div>

        {/* Platform context — every tile below is a count of AVA's own records.
            Previously this row rendered on `!dg.loading` alone, so a FAILED load
            rendered five zeros that looked exactly like a measured empty estate. It
            now discloses the failure instead. */}
        {dg.error && (
          <div className="mb-6 p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-600 flex-shrink-0 mt-0.5" />
            <p className="text-xs text-rose-800">
              <strong>Platform context unavailable.</strong> {dg.error} — use-case, agent, data-source and
              guardrail counts are omitted rather than shown as zero.
            </p>
          </div>
        )}
        {!dg.loading && !dg.error && (
          <>
          <div className="flex items-center gap-2 mb-2">
            <h3 className="text-sm font-semibold text-slate-900">Platform Context</h3>
            {/* The badge names only what it can attest. It used to list guardrail records
                unconditionally, which read as a measurement of the two guardrail tiles
                below even when their store was never read. */}
            <LiveDataBadge source={`AVA prioritization + deployments${
              dg.templateStore.state === 'measured' ? ' + guardrail records' : ''
            }`} />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6">
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Use Cases</div>
              <div className="text-2xl font-semibold mt-1 text-blue-600">{dg.useCaseRequirements.length}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">Registered in AVA</div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Agents</div>
              <div className="text-2xl font-semibold mt-1 text-violet-600">{dg.summary.totalAgents}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">Deployed</div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Data Sources</div>
              <div className="text-2xl font-semibold mt-1 text-emerald-600">{dg.agentProfiles.reduce((acc, p) => acc + p.dataSources.length, 0)}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">Connected</div>
            </div>
            {/* BOTH GUARDRAIL TILES ARE GATED ON THE TEMPLATE STORE, not on their counts.
                `GET /guardrails` answers `[]` for an empty table and for a table it could
                not read, so these two published confident zeros over a store nothing had
                reached. A measured 0 still prints: an account that configured nothing is a
                real finding, and withholding it would hide one. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Guardrails</div>
              <div className={`text-2xl font-semibold mt-1 ${
                typeof dg.summary.activeGuardrails === 'number' ? 'text-amber-600' : 'text-slate-400'
              }`}>
                {typeof dg.summary.activeGuardrails === 'number'
                  ? dg.summary.activeGuardrails
                  : NOT_MEASURED}
              </div>
              {typeof dg.summary.activeGuardrails === 'number' ? (
                <div className="text-[11px] text-slate-400 mt-0.5">Active policies</div>
              ) : (
                <div className="mt-1"><NotMeasuredChip title={guardrailWhy} /></div>
              )}
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">PII Types</div>
              <div className={`text-2xl font-semibold mt-1 ${
                dg.summary.uniquePiiTypes === null ? 'text-slate-400' : 'text-rose-600'
              }`}>
                {dg.summary.uniquePiiTypes === null ? NOT_MEASURED : dg.summary.uniquePiiTypes.length}
              </div>
              {dg.summary.uniquePiiTypes === null ? (
                <div className="mt-1"><NotMeasuredChip title={guardrailWhy} /></div>
              ) : (
                <div className="text-[11px] text-slate-400 mt-0.5">Protected</div>
              )}
            </div>
          </div>
          </>
        )}

        {/* Ontology structure KPIs.
            These four tiles used to be a permanently constant 4 / 16 / 8 / 4 derived
            from the invented SEED_OBJECT_TYPES, with NO badge at all, while the chart
            and the Object Types card directly below them both carried one. They are now
            badged in both modes, and in measured mode the two quantities Glue cannot
            supply read "—" instead of borrowing the seed numbers. */}
        <div className="flex items-center gap-2 mb-2">
          <h3 className="text-sm font-semibold text-slate-900">Ontology Structure</h3>
          {glueMeasured ? (
            <LiveDataBadge source="Glue Data Catalog — GetDatabases + GetTables" />
          ) : (
            <MockDataBadge integration="AWS Glue Data Catalog — press Import from Glue Catalog below to measure this account" />
          )}
        </div>
        {glueMeasured ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <StatCard label="Object Types" value={glueObjects.length} variant="info" sub="Glue tables in catalog" />
            <StatCard label="Source Databases" value={glueDatabaseCount} variant="success" sub="Glue databases" />
            <StatCard label="Properties" value={notMeasured} variant="muted" sub="no column list in this API" />
            <StatCard label="Links" value={notMeasured} variant="muted" sub="Glue models no relationships" />
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <StatCard label="Object Types" value={seedObjects} variant="info" sub="reference example, not measured" />
            <StatCard label="Properties" value={seedProperties} variant="info" sub="reference example, not measured" />
            <StatCard label="Links" value={seedLinks} variant="info" sub="reference example, not measured" />
            <StatCard label="Agent Capabilities" value={AGENT_CAPABILITIES.length} variant="muted" sub="query · recommend · stage · act" />
          </div>
        )}

        {/* Ontology Structure Chart. In measured mode the series is tables-per-database,
            the one quantity the Glue payload actually supports — it does not keep
            plotting Properties/Links bars that would have to be invented. */}
        <div className="bg-white rounded-xl border border-slate-200 p-5 mb-6">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900">
              {glueMeasured ? 'Glue Catalog — Tables per Database' : 'Ontology Structure — Properties & Links per Object'}
            </h3>
            {glueMeasured ? (
              <LiveDataBadge source="Glue Data Catalog — GetDatabases + GetTables" />
            ) : (
              <MockDataBadge integration="AWS Glue Data Catalog" />
            )}
          </div>
          <ResponsiveContainer width="100%" height={240}>
            {glueMeasured ? (
              <BarChart data={glueChartData} margin={{ left: 4, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="name" tick={{ fill: '#94a3b8', fontSize: 11 }} />
                <YAxis allowDecimals={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="tables" fill="#3b82f6" name="Tables" radius={[4, 4, 0, 0]} />
              </BarChart>
            ) : (
              <BarChart data={seedChartData} margin={{ left: 4, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="name" tick={{ fill: '#94a3b8', fontSize: 11 }} />
                <YAxis allowDecimals={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="properties" stackId="a" fill="#3b82f6" name="Properties" radius={[0, 0, 0, 0]} />
                <Bar dataKey="links" stackId="a" fill="#8b5cf6" name="Links" radius={[4, 4, 0, 0]} />
              </BarChart>
            )}
          </ResponsiveContainer>
          <div className="flex items-center justify-center gap-4 mt-2">
            {glueMeasured ? (
              <span className="flex items-center gap-1.5 text-[11px] text-slate-600"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#3b82f6' }} />Tables</span>
            ) : (
              <>
                <span className="flex items-center gap-1.5 text-[11px] text-slate-600"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#3b82f6' }} />Properties</span>
                <span className="flex items-center gap-1.5 text-[11px] text-slate-600"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#8b5cf6' }} />Links</span>
              </>
            )}
          </div>
        </div>

        {/* Glue import result. Rendered only once the button has been pressed, so an
            untouched page makes no claim about this account's catalog either way. */}
        {glue.status !== 'idle' && (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 mb-6 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-900">Glue Data Catalog Import</h3>
                {glue.status === 'loaded' && glueObjects.length > 0 && (
                  <LiveDataBadge source="Glue Data Catalog — GetDatabases + GetTables" />
                )}
              </div>
              {glue.status !== 'loading' && (
                <button
                  onClick={importFromGlue}
                  className="text-xs text-blue-600 hover:text-blue-700 font-medium"
                >
                  Re-read catalog
                </button>
              )}
            </div>

            {glue.status === 'loading' && (
              <div className="flex items-center gap-2 py-6 justify-center">
                <div className="w-5 h-5 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
                <span className="text-sm text-slate-500">Reading the Glue Data Catalog…</span>
              </div>
            )}

            {glue.status === 'error' && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-600 flex-shrink-0 mt-0.5" />
                <p className="text-xs text-rose-800">
                  <strong>Could not read the Glue Data Catalog.</strong> {glue.message} — this is not the same as
                  an empty catalog. Nothing above has been updated from this account; the reference model is still
                  showing, badged Demo.
                </p>
              </div>
            )}

            {glue.status === 'loaded' && glue.databases.length === 0 && (
              <div className="text-center py-6">
                <Icon name="circle-stack" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                <div className="text-sm font-medium text-slate-600">No Glue catalog found</div>
                <div className="text-xs text-slate-400 max-w-md mx-auto mt-1">
                  The read succeeded and returned zero databases, so this account has no Glue Data Catalog to
                  derive an ontology from. Create a database and crawl a data source, then re-read. The reference
                  model above stays badged Demo — it is not this account's ontology.
                </div>
                <a
                  href="https://docs.aws.amazon.com/glue/latest/dg/define-database.html"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block mt-3 text-xs text-blue-600 hover:underline"
                >
                  How to create a Glue database →
                </a>
              </div>
            )}

            {glue.status === 'loaded' && glue.databases.length > 0 && (
              <>
                <div className="mb-3 p-3 bg-blue-50 border border-blue-200 rounded-xl flex items-start gap-2">
                  <Icon name="information-circle" className="w-4 h-4 text-blue-600 flex-shrink-0 mt-0.5" />
                  <p className="text-xs text-blue-800">
                    Measured from the <strong>control-plane region</strong> — this endpoint builds its Glue client
                    from <code className="font-mono">AWS_REGION</code>, not the governed-fleet region. The Data
                    Taxonomy view reads <code className="font-mono">GOVERN_AWS_REGION</code> instead, so when the
                    two are configured differently the two pages legitimately list different databases.
                    Table names and types are measured; <strong>properties and relationships are not exposed</strong>
                    {' '}by this API and are shown as "—" rather than guessed.
                  </p>
                </div>
                <div className="space-y-3">
                  {glue.databases.map(db => (
                    <div key={db.name} className="p-3 bg-slate-50 rounded-lg border border-slate-200">
                      <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                          <Icon name="circle-stack" className="w-4 h-4 text-slate-500" />
                          <span className="text-sm font-semibold text-slate-900 font-mono">{db.name}</span>
                        </div>
                        <span className="text-[10px] text-slate-500">
                          {db.tables.length} table{db.tables.length === 1 ? '' : 's'}
                        </span>
                      </div>
                      {db.description && <p className="text-[10px] text-slate-500 mb-2">{db.description}</p>}
                      {db.tables.length === 0 ? (
                        <div className="text-[10px] text-slate-400">
                          Database exists but holds no tables — nothing to derive an object type from.
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {db.tables.map(t => (
                            <span
                              key={t.name}
                              className="text-[10px] px-2 py-0.5 bg-indigo-100 text-indigo-700 rounded font-mono"
                              title={t.table_type ? `Glue table type: ${t.table_type}` : 'Glue table type not reported'}
                            >
                              {t.name}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* Concept Explainer */}
        <div className="bg-gradient-to-br from-indigo-50 to-violet-50 rounded-xl border border-indigo-200/60 p-6 mb-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div>
              <h2 className="text-sm font-semibold text-indigo-900 mb-3">What is an Ontology?</h2>
              <p className="text-sm text-slate-700 mb-4">
                An ontology goes beyond data structure to capture the <strong>meaning</strong> behind your data.
                It defines not just what exists (Objects), but how things relate (Links), what properties they have,
                and what actions can be performed.
              </p>
              <div className="space-y-2">
                <div className="flex items-start gap-2">
                  <span className="text-indigo-600 font-bold text-sm">Objects</span>
                  <span className="text-sm text-slate-600">— The nouns: Customer, Order, Product, Agent</span>
                </div>
                <div className="flex items-start gap-2">
                  <span className="text-indigo-600 font-bold text-sm">Properties</span>
                  <span className="text-sm text-slate-600">— Attributes: name, status, value, date</span>
                </div>
                <div className="flex items-start gap-2">
                  <span className="text-indigo-600 font-bold text-sm">Links</span>
                  <span className="text-sm text-slate-600">— Relationships: owns, contains, causes, governs</span>
                </div>
                <div className="flex items-start gap-2">
                  <span className="text-indigo-600 font-bold text-sm">Actions</span>
                  <span className="text-sm text-slate-600">— The verbs: create, approve, escalate, notify</span>
                </div>
              </div>
            </div>
            <div>
              <h2 className="text-sm font-semibold text-indigo-900 mb-3">Why It Matters for AI Agents</h2>
              <p className="text-sm text-slate-700 mb-4">
                The ontology is the foundation for <strong>human-agent teaming</strong>. Agents operate on the same
                semantic model as humans, with the same governance. They can:
              </p>
              <div className="grid grid-cols-2 gap-2">
                {AGENT_CAPABILITIES.map(cap => (
                  <div key={cap.name} className="p-2.5 bg-white rounded-lg border border-slate-200">
                    <div className="flex items-center gap-2 mb-1">
                      <Icon name={cap.icon} className="w-4 h-4 text-slate-600" />
                      <span className="text-xs font-semibold text-slate-700">{cap.name}</span>
                    </div>
                    <p className="text-[10px] text-slate-600">{cap.description}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Connected Use Cases from AVA */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 mb-6">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Connected Use Cases</h3>
              {/* Gated on the feed, not on the row count.
                  This was a bare `<LiveDataBadge />` — no `live`, no `source` — so it was
                  green unconditionally. `useDataGovernance` reads use cases through
                  `Promise.allSettled` and leaves the array `[]` when the
                  `prioritizationApi` call is slow or rejects, and this panel then rendered
                  "No use cases registered" plus a "Create Use Case" button as a measured
                  finding. `/govern/data/glossary` reads the SAME `dg.useCaseRequirements`
                  and showed "USE CASES 10" — the pages differed only in who lost the race. */}
              {useCases === 'loading' ? (
                <PendingDataBadge api="AVA prioritization (use-case register)" />
              ) : (
                <LiveDataBadge
                  live={dg.sourcesLoaded.useCases}
                  source="AVA prioritization (use-case register)"
                  detail="Registered use cases read from the AVA prioritization service."
                />
              )}
            </div>
            <Link to="/use-cases" className="text-xs text-blue-600 hover:text-blue-700 font-medium">
              View All →
            </Link>
          </div>
          {useCases === 'loading' ? (
            <div className="text-center py-6">
              <div className="w-6 h-6 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin mx-auto mb-2" />
              <div className="text-sm text-slate-500">Reading the use-case register…</div>
            </div>
          ) : useCases === 'unreadable' ? (
            /* Could not read ≠ none registered. No call-to-action here: inviting someone
               to create a use case because the register was unreachable is the wrong
               instruction, and it is how an outage gets mistaken for an empty estate. */
            <div className="text-center py-6">
              <Icon name="exclamation-triangle" className="w-8 h-8 text-amber-400 mx-auto mb-2" />
              <div className="text-sm font-medium text-slate-600">Could not read use cases</div>
              <div className="text-xs text-slate-400 mb-3">
                The AVA prioritization service did not answer, so the number registered is unknown — not zero.
              </div>
              <button
                onClick={dg.refresh}
                className="text-xs px-3 py-1.5 bg-white text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 font-medium"
              >
                Retry
              </button>
            </div>
          ) : useCases === 'empty' ? (
            <div className="text-center py-6">
              <Icon name="clipboard-list" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              <div className="text-sm font-medium text-slate-600">No use cases registered</div>
              <div className="text-xs text-slate-400 mb-3">Register use cases in AVA to map them to your ontology</div>
              <Link to="/use-cases" className="text-xs px-3 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">
                Create Use Case
              </Link>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {dg.useCaseRequirements.slice(0, 6).map(uc => (
                <div key={uc.useCaseId} className="p-3 bg-slate-50 rounded-lg border border-slate-200">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-sm font-medium text-slate-900 truncate">{uc.useCaseName}</span>
                    <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${
                      uc.status === 'Production' ? 'bg-emerald-100 text-emerald-700' :
                      uc.status === 'Pilot' ? 'bg-blue-100 text-blue-700' :
                      'bg-slate-100 text-slate-600'
                    }`}>{uc.status}</span>
                  </div>
                  <div className="text-[10px] text-slate-500 mb-2">{uc.businessDomain}</div>
                  <div
                    className="flex items-center gap-2"
                    title="Illustrative ontology-object mapping — not derived from this use case. Map from Amazon DataZone / Glue Data Catalog for real per-use-case objects."
                  >
                    <span className="text-[9px] text-slate-400">
                      Ontology Objects <span className="text-slate-300">(illustrative)</span>:
                    </span>
                    <span className="text-[9px] px-1.5 py-0.5 bg-indigo-100 text-indigo-700 rounded">Customer</span>
                    <span className="text-[9px] px-1.5 py-0.5 bg-indigo-100 text-indigo-700 rounded">Order</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Connected Agents.

            Everything in this section is now a live read. `useDataGovernance.agentProfiles`
            resolves the guardrail binding from each deployment's own `GUARDRAIL_ID` against
            `guardrail.guardrail_id` (the same join DeploymentList/DeploymentDetail render
            Protected vs Unprotected from), and scopes the PII set to the BOUND guardrail.

            This section previously carried a Demo badge, correctly: the hook attached EVERY
            active guardrail to EVERY deployment and derived piiEntitiesProtected from the
            union across all of them, so every agent showed an identical account-wide count.
            That is fixed, so a Demo badge here would now under-claim measured data.

            The one case that is still NOT measured is a deployment whose `GUARDRAIL_ID`
            resolves to no known template. `dataProtectionSummary` is `null` for those (the
            hook types it `string[] | null` precisely so this cannot be read as zero), and
            they render "unknown" per value rather than a number. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 mb-6">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Agents Using Ontology</h3>
              {/* Same `source` string as the sibling surface (AgentDataProfiles.tsx) so one
                  measurement does not read as two different measurements across views. */}
              <LiveDataBadge source="Deployment GUARDRAIL_ID → Bedrock guardrail templates" />
            </div>
            <Link to="/govern/agents" className="text-xs text-blue-600 hover:text-blue-700 font-medium">
              View Registry →
            </Link>
          </div>
          {/* Same disclosure the sibling view (AgentDataProfiles.tsx) carries for the identical
              data, so two surfaces fed by one join cannot disagree about it. It is now
              conditional on there being something unresolved to disclose — the old
              unconditional "illustrative coverage" banner would under-claim measured data. */}
          {unresolvedAgents > 0 && (
            <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2">
              <Icon name="information-circle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
              <p className="text-xs text-amber-800">
                <strong>{unresolvedAgents} of {dg.agentProfiles.length} deployments have an unresolved guardrail
                reference.</strong> They name a <code className="font-mono">GUARDRAIL_ID</code> that matches no
                guardrail template known to this platform, so their PII counts below read "unknown" rather than a
                number. Everything else in this section is measured from each deployment's own record.
              </p>
            </div>
          )}
          {dg.agentProfiles.length === 0 ? (
            <div className="text-center py-6">
              <Icon name="cpu-chip" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              <div className="text-sm font-medium text-slate-600">No agents deployed</div>
              <div className="text-xs text-slate-400 mb-3">Deploy agents to see how they interact with your ontology</div>
              <Link to="/applications" className="text-xs px-3 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">
                Deploy Agent
              </Link>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {dg.agentProfiles.slice(0, 4).map(agent => (
                <div key={agent.deploymentId} className="p-3 bg-slate-50 rounded-lg border border-slate-200">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-medium text-slate-900">{agent.deploymentName}</span>
                    <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${
                      agent.status === 'deployed' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
                    }`}>{agent.status}</span>
                  </div>
                  {/* Per-value provenance, not just per-section — these cards are the part a
                      reader screenshots. The "(illustrative)" suffixes are gone because the
                      values are measured; an unresolved binding says "unknown" instead, which
                      is a different claim from a zero. */}
                  <div className="flex items-center gap-4 text-[10px]">
                    <span className="text-slate-500">Data Sources: <span className="text-blue-600 font-medium">{agent.dataSources.length}</span></span>
                    {agent.danglingGuardrailId ? (
                      <span
                        className="text-amber-700"
                        title={`This deployment references guardrail ${agent.danglingGuardrailId}, which matches no guardrail template known to this platform. Something is attached in AWS but its configuration cannot be read here, so its protection is neither measured as present nor as absent.`}
                      >
                        Guardrail: <span className="font-medium">unresolved</span>
                        <span className="text-amber-600"> · PII unknown</span>
                      </span>
                    ) : (
                      <>
                        <span
                          className="text-slate-500"
                          title="Measured from this deployment's own GUARDRAIL_ID parameter joined to the guardrail template it names — the same binding the Build module renders Protected / Unprotected from."
                        >
                          Guardrails: <span className="text-emerald-600 font-medium">{agent.guardrails.length}</span>
                        </span>
                        <span
                          className="text-slate-500"
                          title="PII entity types configured on the guardrail THIS agent is bound to. Zero means the deployment names no guardrail, or the bound guardrail configures no PII entities."
                        >
                          PII: <span className="text-violet-600 font-medium">{agent.dataProtectionSummary.piiEntitiesProtected?.length ?? 0}</span>
                        </span>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Object Types.
            Measured mode lists the real Glue tables, each with its database and Glue
            table type, and says outright that properties/links are unavailable rather
            than rendering an empty chip row that would read as "this object has no
            properties". Unmeasured mode keeps the reference example, badged Demo. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 mb-6">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Object Types</h3>
            {glueMeasured ? (
              <LiveDataBadge source="Glue Data Catalog — GetDatabases + GetTables" />
            ) : (
              <MockDataBadge integration="AWS Glue Data Catalog" />
            )}
          </div>
          {glueMeasured ? (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              {glueObjects.map(obj => (
                <div key={`${obj.database}.${obj.name}`} className="p-4 bg-slate-50 rounded-lg border border-slate-200">
                  <div className="text-sm font-semibold text-slate-900 mb-1 font-mono break-all">{obj.name}</div>
                  <div className="text-[10px] text-slate-500 mb-2 font-mono break-all">{obj.database}</div>
                  <div className="mb-2">
                    <div className="text-[9px] font-semibold text-slate-500 uppercase mb-1">Glue Table Type</div>
                    <span className="text-[9px] px-1.5 py-0.5 bg-slate-200 text-slate-700 rounded">
                      {obj.tableType || 'not reported'}
                    </span>
                  </div>
                  <div>
                    <div className="text-[9px] font-semibold text-slate-500 uppercase mb-1">Properties &amp; Links</div>
                    <div
                      className="text-[10px] text-slate-400"
                      title="GET /api/v1/knowledge/glue/databases models a table as { name, table_type }. It returns no column list and Glue models no inter-table relationships, so neither is available to show here."
                    >
                      Not exposed by this API
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              {SEED_OBJECT_TYPES.map(obj => (
                <div key={obj.name} className="p-4 bg-slate-50 rounded-lg border border-slate-200">
                  <div className="text-sm font-semibold text-slate-900 mb-2">{obj.name}</div>
                  <div className="mb-2">
                    <div className="text-[9px] font-semibold text-slate-500 uppercase mb-1">Properties</div>
                    <div className="flex flex-wrap gap-1">
                      {obj.properties.map(prop => (
                        <span key={prop} className="text-[9px] px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded">{prop}</span>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="text-[9px] font-semibold text-slate-500 uppercase mb-1">Links</div>
                    <div className="space-y-0.5">
                      {obj.links.map(link => (
                        <div key={link} className="text-[10px] text-slate-600">{link}</div>
                      ))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* AWS Services */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 mb-6">
          <div className="flex items-center gap-2 mb-3">
            <span className="text-sm font-semibold text-slate-900">AWS Services for Ontology Management</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium">AWS</span>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-4 gap-3">
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
              <div className="text-xs font-semibold text-slate-800 mb-1">Amazon Neptune</div>
              <p className="text-[10px] text-slate-600 mb-2">Graph database for storing ontology as knowledge graph. Supports RDF and property graphs.</p>
              <a href="https://aws.amazon.com/neptune/" target="_blank" rel="noopener noreferrer" className="text-[9px] text-blue-600 hover:underline">Learn more →</a>
            </div>
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
              <div className="text-xs font-semibold text-slate-800 mb-1">AWS Glue Data Catalog</div>
              <p className="text-[10px] text-slate-600 mb-2">Centralized metadata repository. Integrates with ontology for data discovery.</p>
              <a href="https://aws.amazon.com/glue/" target="_blank" rel="noopener noreferrer" className="text-[9px] text-blue-600 hover:underline">Learn more →</a>
            </div>
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
              <div className="text-xs font-semibold text-slate-800 mb-1">Amazon Bedrock Knowledge Bases</div>
              <p className="text-[10px] text-slate-600 mb-2">Semantic search powered by ontology relationships. Enables graph RAG patterns.</p>
              <a href="https://aws.amazon.com/bedrock/knowledge-bases/" target="_blank" rel="noopener noreferrer" className="text-[9px] text-blue-600 hover:underline">Learn more →</a>
            </div>
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
              <div className="text-xs font-semibold text-slate-800 mb-1">Amazon DataZone</div>
              <p className="text-[10px] text-slate-600 mb-2">Business glossary and data catalog. Aligns with ontology definitions.</p>
              <a href="https://aws.amazon.com/datazone/" target="_blank" rel="noopener noreferrer" className="text-[9px] text-blue-600 hover:underline">Learn more →</a>
            </div>
          </div>
        </div>

        {/* Get Started */}
        <div className="bg-slate-50 rounded-xl border border-slate-200 p-5">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 rounded-lg bg-indigo-500 flex items-center justify-center text-white">
              <Icon name="circle-stack" className="w-5 h-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-900">Build Your Ontology</div>
              <div className="text-xs text-slate-500">Define the semantic model for your AI agents</div>
            </div>
          </div>
          <p className="text-xs text-slate-600 mb-3">
            Start by identifying your core business objects and their relationships.
            The ontology will become the foundation for agent reasoning, scenario planning, and decision lineage.
          </p>
          {/* AVA stores no ontology of its own — there is no object-type route in the
              backend, so the removed "Create Object Type" button could only ever have
              shown a "coming soon" toast. Saying so is more use than a button that
              does nothing. The Glue import beside it is a real read. */}
          <p className="text-xs text-slate-500 mb-4">
            AVA has no ontology store of its own, so object types cannot be authored here. The catalog import
            below is a real read of AWS Glue; author objects in Glue or Amazon DataZone and re-import.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={importFromGlue}
              disabled={glue.status === 'loading'}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-medium rounded-lg transition-colors"
            >
              {glue.status === 'loading' ? 'Reading Glue Catalog…' : 'Import from Glue Catalog'}
            </button>
            <Link
              to="/capabilities/knowledge"
              className="px-3 py-1.5 bg-white border border-slate-300 hover:border-slate-400 text-slate-700 text-xs font-medium rounded-lg transition-colors"
            >
              Connect Knowledge Base
            </Link>
            <Link
              to="/use-cases"
              className="px-3 py-1.5 bg-white border border-slate-300 hover:border-slate-400 text-slate-700 text-xs font-medium rounded-lg transition-colors"
            >
              Map Use Cases
            </Link>
          </div>
        </div>

        {toast && (
          <div className="fixed bottom-6 right-6 px-4 py-3 rounded-lg shadow-lg text-sm font-medium z-50 bg-slate-800 text-white">
            {toast}
          </div>
        )}
      </div>
    </div>
  );
}
