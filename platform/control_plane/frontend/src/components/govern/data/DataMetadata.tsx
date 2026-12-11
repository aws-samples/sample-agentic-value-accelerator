/**
 * DataMetadata — RAG metadata schemas, over the REAL Bedrock Knowledge Base inventory
 *
 * WHAT CHANGED AND WHY
 * --------------------
 * Every KPI on this page used to come from `METADATA_EXTRACTION_STATS`, a
 * hand-written literal: 12,500 documents processed, 11,200 with metadata, 89.6%
 * extraction coverage, 5.2 attributes per document, a donut split 8,400
 * auto-extracted / 2,800 manually tagged, filter-usage counts with success
 * rates, and four "recent extractions" with invented confidence scores
 * (0.95 / 0.92 / 0.98 / 0.89) and future timestamps. None of it was measured.
 * The page's own badge named the integration that would have produced it —
 * "Amazon Bedrock Knowledge Bases" — and that endpoint has existed all along:
 * `GET /api/v1/govern/knowledge-bases`, already consumed by
 * KnowledgeBaseGovernance.
 *
 * So the fabricated tiles are gone and the live inventory is read instead. The
 * endpoint returns fewer facts than the literal claimed, so this page now shows
 * fewer numbers: knowledge bases, how many are active, attached data sources,
 * and the storage-type / embedding-model breakdowns. There is no document count
 * and no extraction-confidence figure anywhere in the response, so neither is
 * rendered — a missing fact is shown as missing rather than filled in.
 *
 * WHAT IS STILL SEEDED, AND IS BADGED AS SUCH
 * -------------------------------------------
 * `METADATA_SCHEMAS` is a library of attribute/filter TEMPLATES to apply to a
 * knowledge base. It describes nothing about the reader's account, so its
 * panels keep a MockDataBadge and its tiles only ever count the templates
 * themselves. The per-schema `datasetCount` ("3 datasets") is no longer
 * rendered: it was a claim about the reader's estate, not a property of the
 * template.
 */

import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { PieChart, Pie, Cell, ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import { governKnowledgeBasesApi, type AwsKnowledgeBasesResponse } from '../../../api/client';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import UnifiedGuide, { DATA_METADATA_GUIDE } from '../UnifiedGuide';
import { METADATA_SCHEMAS, tooltipStyle } from './dataGovernanceData';
import StatCard from '../StatCard';
import { Icon } from '../icons';

// ─────────────────────────── Helpers ───────────────────────────

/**
 * Reduce an embedding-model reference to something displayable without ever
 * rendering an account-bearing ARN raw.
 *
 * Foundation-model ARNs look like
 *   arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0
 * so the segment after the final "/" is the model id — and that id keeps its
 * own ":0" version suffix. The live response for this account returns the bare
 * id (`amazon.titan-embed-text-v2:0`) with no slash at all, so splitting on the
 * final ":" unconditionally would display just "0".
 */
function shortenEmbeddingModel(ref?: string | null): string {
  if (!ref) return 'Not specified';
  const trimmed = ref.trim();
  if (trimmed.includes('/')) return trimmed.substring(trimmed.lastIndexOf('/') + 1);
  if (trimmed.startsWith('arn:')) return trimmed.substring(trimmed.lastIndexOf(':') + 1);
  return trimmed;
}

/** OPENSEARCH_SERVERLESS -> "Opensearch Serverless" */
function fmtStorageType(storageType?: string | null): string {
  if (!storageType) return 'Unknown';
  return storageType
    .split(/[_\s]+/)
    .map(w => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(' ');
}

function fmtDate(s?: string | null): string | null {
  if (!s) return null;
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

const STORAGE_COLORS = ['#8b5cf6', '#3b82f6', '#10b981', '#f59e0b', '#06b6d4', '#ef4444'];

// ─────────────────────────── Component ───────────────────────────

export default function DataMetadata() {
  const [selectedSchema, setSelectedSchema] = useState(METADATA_SCHEMAS[0]?.id ?? null);
  const schema = METADATA_SCHEMAS.find(s => s.id === selectedSchema);

  // Live Bedrock KB inventory — the only measured data on this page.
  const [kbs, setKbs] = useState<AwsKnowledgeBasesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    governKnowledgeBasesApi
      .list(100)
      .then(res => {
        if (!cancelled) setKbs(res);
      })
      .catch(err => {
        console.warn('Knowledge base inventory fetch failed:', err);
        // Drop the result entirely. There is no fallback literal to fall back
        // TO any more, and inventing one is what this page was fixed for.
        if (!cancelled) {
          setKbs(null);
          setError(err?.message || 'Failed to load knowledge bases');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const kbLive = !!kbs?.live;
  const storageEntries = Object.entries(kbs?.by_storage_type ?? {});
  const embeddingEntries = Object.entries(kbs?.by_embedding_model ?? {});

  // Donut: knowledge bases by vector-store type. Real counts from the response.
  const storageChartData = storageEntries.map(([type, count], i) => ({
    name: fmtStorageType(type),
    value: count,
    color: STORAGE_COLORS[i % STORAGE_COLORS.length],
  }));

  // Counts of the local TEMPLATE library — a property of the templates, not of AWS.
  const totalAttributes = METADATA_SCHEMAS.reduce((sum, s) => sum + s.attributes.length, 0);
  const filterableAttributes = METADATA_SCHEMAS.reduce(
    (sum, s) => sum + s.attributes.filter(a => a.filterable).length,
    0,
  );
  const schemaAttrData = METADATA_SCHEMAS.map(s => ({
    name: s.name,
    required: s.attributes.filter(a => a.required).length,
    optional: s.attributes.filter(a => !a.required).length,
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
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Metadata Management</h1>
              {loading ? (
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-400 border border-slate-200">
                  Reading Bedrock…
                </span>
              ) : (
                <LiveDataBadge
                  source="Bedrock Knowledge Bases"
                  live={kbLive}
                  detail={kbs?.source ?? undefined}
                />
              )}
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              RAG metadata schema templates, over the live Bedrock Knowledge Base inventory they apply
              to. Inventory counts are read from AWS; the schemas and filters below are templates.
            </p>
          </div>
        </div>

        {/* Make This Live in AWS */}
        <UnifiedGuide {...DATA_METADATA_GUIDE} />

        {/* ── Live KB inventory KPIs ──
            Only facts the endpoint actually returns. There is no document count,
            no coverage percentage and no extraction confidence in the response,
            so there are no tiles for them. */}
        {error || (!loading && !kbs) ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 mb-6 flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
            <div>
              <div className="text-sm font-medium text-slate-700">Knowledge Base inventory unavailable</div>
              <p className="text-xs text-slate-500 mt-0.5">
                {error ?? 'The inventory endpoint returned no data.'} No inventory numbers are shown —
                this page has no seeded figures to show in their place.
              </p>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <StatCard
              label="Knowledge Bases"
              value={kbs ? kbs.total : '—'}
              variant="info"
              sub={kbs ? `${kbs.active} active` : 'reading…'}
            />
            <StatCard
              label="Data Sources"
              value={kbs ? kbs.total_data_sources : '—'}
              variant="default"
              sub={kbs ? 'attached across all knowledge bases' : 'reading…'}
            />
            {/* "Vector store TYPES", because `storageEntries.length` counts the distinct
                storage backends, not the stores. The old label read "Vector Stores 2" over
                a sub-line that itemised "S3 Vectors (3) • OpenSearch Serverless (3)" — the
                tile and its own caption disagreed by a factor of three. The value is right;
                only the noun was wrong. */}
            <StatCard
              label="Vector Store Types"
              value={kbs ? storageEntries.length : '—'}
              variant="default"
              sub={kbs ? storageEntries.map(([t, c]) => `${fmtStorageType(t)} (${c})`).join(' • ') || 'none reported' : 'reading…'}
            />
            <StatCard
              label="Embedding Models"
              value={kbs ? embeddingEntries.length : '—'}
              variant="muted"
              sub={kbs ? embeddingEntries.map(([m, c]) => `${shortenEmbeddingModel(m)} (${c})`).join(' • ') || 'none reported' : 'reading…'}
            />
          </div>
        )}

        {/* ── Charts: real vector-store split + template attribute counts ── */}
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_2fr] gap-4 mb-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-900">Knowledge Bases by Vector Store</h3>
              {!loading && <LiveDataBadge source="Bedrock" live={kbLive} detail={kbs?.source ?? undefined} />}
            </div>
            {storageChartData.length === 0 ? (
              <div className="h-[200px] flex flex-col items-center justify-center text-center">
                <Icon name="circle-stack" className="w-8 h-8 text-slate-300 mb-2" />
                <div className="text-sm font-medium text-slate-600">
                  {loading ? 'Reading inventory…' : 'No knowledge bases reported'}
                </div>
                <p className="text-xs text-slate-400 mt-0.5">
                  {loading ? '' : 'Nothing to split by vector store in the governed regions.'}
                </p>
              </div>
            ) : (
              <>
                <ResponsiveContainer width="100%" height={200}>
                  <PieChart>
                    <Pie data={storageChartData} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={50} outerRadius={80} paddingAngle={2}>
                      {storageChartData.map(d => <Cell key={d.name} fill={d.color} />)}
                    </Pie>
                    <Tooltip contentStyle={tooltipStyle} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 -mt-2">
                  {storageChartData.map(d => (
                    <span key={d.name} className="flex items-center gap-1.5 text-[11px] text-slate-600">
                      <span className="w-2.5 h-2.5 rounded-full" style={{ background: d.color }} />{d.name} ({d.value})
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-900">Attributes per Schema Template</h3>
                <span className="text-[11px] text-slate-400">
                  {METADATA_SCHEMAS.length} templates • {totalAttributes} attributes • {filterableAttributes} filterable
                </span>
              </div>
              <MockDataBadge integration="Metadata schema templates — authored here, not read from a knowledge base" />
            </div>
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={schemaAttrData} margin={{ left: 4, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="name" tick={{ fill: '#94a3b8', fontSize: 10 }} />
                <YAxis allowDecimals={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="required" stackId="a" fill="#8b5cf6" name="Required" />
                <Bar dataKey="optional" stackId="a" fill="#3b82f6" radius={[4, 4, 0, 0]} name="Optional" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="grid grid-cols-[280px_1fr] gap-6 mb-6">
          {/* Schema selector */}
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-900">Schema Templates</h3>
              <MockDataBadge integration="Metadata schema templates — authored here, not read from a knowledge base" />
            </div>
            <div className="space-y-2">
              {METADATA_SCHEMAS.map(s => (
                <button
                  key={s.id}
                  onClick={() => setSelectedSchema(s.id)}
                  className={`w-full text-left p-3 rounded-lg transition-colors ${
                    selectedSchema === s.id
                      ? 'bg-violet-100 border border-violet-300'
                      : 'bg-slate-50 border border-slate-100 hover:border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-slate-900">{s.name}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">
                      {s.attributes.length} attrs
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-500 mt-1">{s.description}</p>
                </button>
              ))}
            </div>
          </div>

          {/* Schema details */}
          {schema && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-slate-200 p-5">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-sm font-semibold text-slate-900">{schema.name} Schema</h3>
                  {/* Counts the template's own attributes. The old chip here read
                      "N datasets", a claim about the reader's estate that nothing
                      measured. */}
                  <span className="text-[10px] px-2 py-1 bg-violet-100 text-violet-700 rounded">
                    {schema.attributes.length} attributes • {schema.attributes.filter(a => a.filterable).length} filterable
                  </span>
                </div>
                <p className="text-xs text-slate-600 mb-4">{schema.description}</p>

                <h4 className="text-xs font-semibold text-slate-700 mb-2">Attributes</h4>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500 border-b border-slate-200">
                        <th scope="col" className="pb-2 font-medium">Name</th>
                        <th scope="col" className="pb-2 font-medium">Type</th>
                        <th scope="col" className="pb-2 font-medium">Required</th>
                        <th scope="col" className="pb-2 font-medium">Filterable</th>
                        <th scope="col" className="pb-2 font-medium">Examples</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {schema.attributes.map(attr => (
                        <tr key={attr.name} className="hover:bg-slate-50">
                          <td className="py-2 font-mono text-slate-900">{attr.name}</td>
                          <td className="py-2">
                            <span className="px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded text-[10px]">{attr.type}</span>
                          </td>
                          <td className="py-2">
                            {attr.required && <span className="text-emerald-600">Yes</span>}
                          </td>
                          <td className="py-2">
                            {attr.filterable && <span className="text-violet-600">Yes</span>}
                          </td>
                          <td className="py-2 text-slate-500 text-[10px]">{attr.examples.slice(0, 3).join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Pre-built filters. Full width now: the "Filter Usage Stats" panel
                  that used to sit beside it rendered invented usage counts and
                  success rates, and no API reports either. */}
              <div className="bg-white rounded-xl border border-slate-200 p-5">
                <div className="flex items-center justify-between mb-3">
                  <h4 className="text-xs font-semibold text-slate-700">Pre-built RAG Filters</h4>
                  <span className="text-[10px] text-slate-400">
                    Templates to apply at retrieval time — usage is not instrumented
                  </span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                  {schema.ragFilters.map((f, i) => (
                    <div key={i} className="p-3 bg-slate-50 rounded-lg border border-slate-100">
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs font-medium text-slate-900">{f.name}</span>
                      </div>
                      <div className="font-mono text-[10px] text-blue-600 bg-blue-50 px-2 py-1 rounded mb-1 break-all">
                        {f.filter}
                      </div>
                      <div className="text-[10px] text-slate-500">{f.description}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ── Live inventory detail: what the templates above would be applied to.
               Replaces the old "Recent Metadata Extractions" panel, whose four
               rows carried invented confidence scores and timestamps. ── */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Knowledge Bases in Scope</h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Ingestion targets for the metadata schemas above. Bedrock reports no per-document
                extraction counts or confidence scores, so none are shown.
              </p>
            </div>
            {!loading && <LiveDataBadge source="Bedrock" live={kbLive} detail={kbs?.source ?? undefined} />}
          </div>

          {loading ? (
            <div className="px-5 py-10 flex items-center justify-center gap-3">
              <div className="w-5 h-5 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
              <span className="text-sm text-slate-500">Reading knowledge bases from Bedrock…</span>
            </div>
          ) : !kbs || kbs.knowledge_bases.length === 0 ? (
            <div className="px-5 py-10 text-center">
              <Icon name="circle-stack" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              <div className="text-sm font-medium text-slate-600">No knowledge bases reported</div>
              <div className="text-xs text-slate-400 mt-0.5">
                {error
                  ? 'The inventory endpoint could not be reached.'
                  : 'ListKnowledgeBases returned nothing in the governed regions.'}
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-slate-500 border-b border-slate-200 bg-slate-50/50">
                    <th scope="col" className="px-5 py-2 font-medium">Knowledge Base</th>
                    <th scope="col" className="px-3 py-2 font-medium">Status</th>
                    <th scope="col" className="px-3 py-2 font-medium">Vector Store</th>
                    <th scope="col" className="px-3 py-2 font-medium">Embedding Model</th>
                    <th scope="col" className="px-3 py-2 font-medium text-right">Data Sources</th>
                    <th scope="col" className="px-5 py-2 font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {kbs.knowledge_bases.map(kb => (
                    <tr key={kb.knowledge_base_id} className="hover:bg-slate-50">
                      <td className="px-5 py-2.5 font-medium text-slate-900">{kb.name}</td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] ${
                            (kb.status || '').toUpperCase() === 'ACTIVE'
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {kb.status || 'Unknown'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-slate-600">{fmtStorageType(kb.storage_type)}</td>
                      <td className="px-3 py-2.5 font-mono text-[10px] text-slate-600">
                        {shortenEmbeddingModel(kb.embedding_model_arn)}
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-700">{kb.data_source_count}</td>
                      <td className="px-5 py-2.5 text-slate-500">{fmtDate(kb.updated_at) ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {kbs.note && (
                <div className="px-5 py-2 bg-slate-50/50 border-t border-slate-100 text-[10px] text-slate-500">
                  {kbs.note}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
