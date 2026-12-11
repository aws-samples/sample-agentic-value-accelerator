/**
 * DataTaxonomy — Hierarchical classification management
 * Category schemas integrated with AVA platform and AWS services
 *
 * The taxonomy itself is read live: Glue data domains + Macie sensitivity
 * categories, each gated on its own response's `live` flag, with
 * SAMPLE_TAXONOMY as the structural fallback when neither returns anything.
 *
 * Two things that did NOT follow that gate have been fixed:
 *  - The structure KPI row (Categories / Subcategories / Total Nodes /
 *    Hierarchy Depth) carried no badge, so when the live fetch came back empty
 *    the fallback's 3 / 12 / 15 read as a measurement of the reader's catalog.
 *    It now takes the same `taxonomyLive` ternary as the panels below it.
 *  - "Hierarchy Depth" was `taxonomy.some(n => n.children?.length) ? 2 : 1`,
 *    which could never exceed 2 however deep the live tree got, while being
 *    rendered as "levels deep". It is now computed recursively.
 */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { useDataGovernance, useCasePanelState } from './useDataGovernance';
import { governDataCatalogApi } from '../../../api/client';
import { countLabel, sumMeasured } from './dataGovernanceDerive';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { tooltipStyle } from './dataGovernanceData';
import StatCard from '../StatCard';
import { Icon } from '../icons';

interface TaxonomyNode {
  id: string;
  name: string;
  /**
   * THREE STATES, not two.
   *   `undefined` — this node carries no count of its own (the fallback structure).
   *   `null`      — the count was ATTEMPTED and REFUSED. Renders as "unknown".
   *   a number    — measured, `0` included and `0` still means zero.
   * `resolveCount` below preserves all three; do not collapse null into 0 or into the
   * use-case fallback, which is a different population entirely.
   */
  count?: number | null;
  children?: TaxonomyNode[];
}

// Shapes returned by the (untyped) data-catalog sensitivity/domains endpoints.
interface SensitivityResponse {
  live: boolean;
  breakdown: { category: string; count: number; color: string; examples: string[] }[];
}
interface DomainsResponse {
  live: boolean;
  /** `table_count` is null for a database whose `glue:GetTables` call was refused — the
   *  database was measured, its table count was not. Mirrors `DataDomain` in client.ts. */
  domains: { name: string; table_count: number | null; classification: string | null }[];
  /** measured + unmeasured == attempted. Short of `attempted` means some rows are null. */
  domains_table_count_measured?: number;
  domains_table_count_attempted?: number;
}

/**
 * Fallback structure, used only when the live catalog returns nothing. Carries
 * names and nesting ONLY — every `count: 0` was deleted. Those zeros were
 * hardcoded, not counted: `resolveCount` happens to prefer `getCount()` for
 * this fallback today, so they rendered nowhere, but a literal zero sitting in
 * an optional count field is one `preferNodeCount` flag away from being
 * displayed as a measurement. Omitting the field keeps "unknown" (undefined)
 * distinguishable from a real zero.
 */
const SAMPLE_TAXONOMY: TaxonomyNode[] = [
  {
    id: '1',
    name: 'Business Domains',
    children: [
      { id: '1.1', name: 'Financial Services' },
      { id: '1.2', name: 'Healthcare' },
      { id: '1.3', name: 'Retail' },
      { id: '1.4', name: 'Manufacturing' },
    ],
  },
  {
    id: '2',
    name: 'AI Use Case Types',
    children: [
      { id: '2.1', name: 'Document Processing' },
      { id: '2.2', name: 'Customer Service' },
      { id: '2.3', name: 'Data Analysis' },
      { id: '2.4', name: 'Code Generation' },
    ],
  },
  {
    id: '3',
    name: 'Data Sensitivity',
    children: [
      { id: '3.1', name: 'Public' },
      { id: '3.2', name: 'Internal' },
      { id: '3.3', name: 'Confidential' },
      { id: '3.4', name: 'Restricted' },
    ],
  },
];

/**
 * Real depth of the tree. The previous expression —
 * `taxonomy.some(n => n.children?.length) ? 2 : 1` — could only ever return 1
 * or 2 while being rendered as "levels deep", so a deeper live taxonomy would
 * have been understated and the tile was a constant in disguise.
 */
function treeDepth(nodes: TaxonomyNode[]): number {
  if (!nodes.length) return 0;
  return 1 + Math.max(...nodes.map(n => treeDepth(n.children ?? [])));
}

function TaxonomyTree({ nodes, useCases, depth = 0, preferNodeCount = false }: { nodes: TaxonomyNode[]; useCases: { businessDomain: string }[]; depth?: number; preferNodeCount?: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(nodes.map(n => n.id)));

  const toggle = (id: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Count use cases per domain
  const getCount = (nodeName: string): number => {
    return useCases.filter(uc =>
      uc.businessDomain?.toLowerCase().includes(nodeName.toLowerCase())
    ).length;
  };

  // With live data, use the node's own count (Macie objects / Glue tables);
  // otherwise derive counts from the registered use cases.
  //
  // `null` is RETURNED, not swallowed. The old expression was
  // `preferNodeCount && n.count != null ? n.count : getCount(n.name)`, whose `!= null`
  // test looked like a null guard but was a silent SUBSTITUTION: a Glue database whose
  // table listing was refused fell through to the use-case counter and rendered a number
  // from a completely different population under a Live badge. `undefined` (the fallback
  // structure's nodes, which carry no count) still takes that fallback — that one is
  // deliberate and is why the two cases are now distinguished.
  const resolveCount = (n: TaxonomyNode): number | null =>
    preferNodeCount && n.count !== undefined ? n.count : getCount(n.name);

  return (
    <div className="space-y-0.5">
      {nodes.map(node => {
        // A parent sums only its MEASURED children and reports how many it had to leave
        // out, so the badge is legible as a floor instead of quietly shrinking. All
        // children unmeasured => the parent is unmeasured too, not 0. `sumMeasured` is
        // pure and unit-tested in `test_unmeasured_numerics.test.ts`.
        const childSum = node.children ? sumMeasured(node.children.map(resolveCount)) : null;
        const unknownChildren = childSum ? childSum.attempted - childSum.measured : 0;
        const count = childSum ? childSum.total : resolveCount(node);
        // The chip TEXT comes from the tested helper so the three-state rule lives in one
        // place. `showZero` is `preferNodeCount`: a live Glue/Macie 0 is a measurement and
        // must print, while a derived use-case 0 only means "no use case mentions this
        // category" and would chip every fallback row with noise. `null` back means omit
        // the chip entirely — distinct from the string 'unknown'.
        const countText = countLabel(count, { showZero: preferNodeCount });
        return (
          <div key={node.id}>
            <div
              className={`flex items-center gap-2 py-1.5 px-2 rounded hover:bg-slate-100 cursor-pointer transition-colors ${
                depth === 0 ? 'font-medium' : ''
              }`}
              style={{ paddingLeft: `${depth * 16 + 8}px` }}
              onClick={() => node.children && toggle(node.id)}
            >
              {node.children ? (
                <Icon
                  name="chevron-right"
                  className={`w-3.5 h-3.5 text-slate-400 transition-transform ${expanded.has(node.id) ? 'rotate-90' : ''}`}
                  strokeWidth={2}
                />
              ) : (
                <span className="w-3.5 h-3.5 flex items-center justify-center">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-300" />
                </span>
              )}
              <span className={`text-sm ${depth === 0 ? 'text-slate-900' : 'text-slate-700'}`}>{node.name}</span>
              {/* THREE ARMS, and none of them is a number standing in for a refusal.
                  `count === null` is tested FIRST because `null > 0` is false and would
                  otherwise render nothing — a blank that reads as zero. `countText ===
                  null` is the separate "omit the chip" case and must not be confused with
                  the string 'unknown'. */}
              {count === null ? (
                <span
                  className="text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-500 rounded-full ml-auto inline-flex items-center gap-0.5"
                  title="Table count unavailable: the Glue GetTables call for this domain was refused. Not zero — unknown."
                >
                  <Icon name="information-circle" className="w-2.5 h-2.5" strokeWidth={2} />
                  {countText}
                </span>
              ) : countText !== null ? (
                <span className="text-[10px] px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded-full ml-auto">
                  {countText}
                  {unknownChildren > 0 && (
                    <span
                      className="ml-1 text-slate-500"
                      title={`${unknownChildren} of ${childSum?.attempted} rows had no readable count and are excluded, so this is a floor`}
                    >
                      +{unknownChildren} unknown
                    </span>
                  )}
                </span>
              ) : null}
            </div>
            {node.children && expanded.has(node.id) && (
              <TaxonomyTree nodes={node.children} useCases={useCases} depth={depth + 1} preferNodeCount={preferNodeCount} />
            )}
          </div>
        );
      })}
    </div>
  );
}

const TAXONOMY_COLORS = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#06b6d4', '#ef4444'];

export default function DataTaxonomy() {
  const dg = useDataGovernance();
  // Same single decision as `/govern/data/ontology` — see `useCasePanelState`.
  const useCases = useCasePanelState(dg.loading, dg.sourcesLoaded.useCases, dg.useCaseRequirements.length);
  const [toast, setToast] = useState<string | null>(null);

  // Live classification taxonomy: Glue data domains + Macie sensitivity categories.
  const [liveTaxonomy, setLiveTaxonomy] = useState<TaxonomyNode[] | null>(null);
  // How many Glue domains came back with a null `table_count` (GetTables refused), out of
  // how many were attempted. Held separately from the tree because it is a statement about
  // the WHOLE panel — the per-row "unknown" chip says which rows, this says that the
  // domain totals above are a floor.
  const [domainCountGap, setDomainCountGap] = useState<{ unknown: number; attempted: number } | null>(null);
  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([governDataCatalogApi.sensitivity(), governDataCatalogApi.domains()])
      .then(([sensRes, domRes]) => {
        if (cancelled) return;
        const sens: SensitivityResponse | null = sensRes.status === 'fulfilled' ? sensRes.value : null;
        const dom: DomainsResponse | null = domRes.status === 'fulfilled' ? domRes.value : null;
        const nodes: TaxonomyNode[] = [];
        if (dom?.live && dom.domains?.length) {
          nodes.push({
            id: 'domains', name: 'Data Domains',
            // `table_count` may be null. It is carried through AS null — see the three
            // states on TaxonomyNode.count — so the row renders "unknown" instead of
            // falling through to the use-case counter, which counts something else.
            children: dom.domains.map((d, i) => ({ id: `dom-${i}`, name: d.name, count: d.table_count })),
          });
          // Counted from the rows rather than trusted from the payload's own
          // `domains_table_count_*` fields, so an older backend that does not send them
          // still gets the disclosure right.
          const unknown = dom.domains.filter(d => d.table_count === null).length;
          if (unknown > 0) setDomainCountGap({ unknown, attempted: dom.domains.length });
        }
        if (sens?.live && sens.breakdown?.length) {
          nodes.push({
            id: 'sensitivity', name: 'Data Sensitivity',
            children: sens.breakdown.map((b, i) => ({ id: `sens-${i}`, name: b.category, count: b.count })),
          });
        }
        if (nodes.length) setLiveTaxonomy(nodes);
      })
      .catch(() => { /* keep SAMPLE_TAXONOMY */ });
    return () => { cancelled = true; };
  }, []);

  const flashToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2800);
  };

  // Extract unique business domains from use cases
  const domains = [...new Set(dg.useCaseRequirements.map(uc => uc.businessDomain).filter(Boolean))];
  // ALIGNED WITH THE DOMAIN DERIVATION ABOVE, which drops a falsy `businessDomain`.
  // The "Categorized" tile counted EVERY use-case requirement, so a requirement with no
  // business domain was reported as categorized while contributing nothing to the
  // `domains` count rendered immediately to its left.
  const categorizedUseCases = dg.useCaseRequirements.filter(uc => !!uc.businessDomain).length;
  // One entry per DISTINCT resolved path, which is what `agentProfiles` now produces.
  // Before the dedupe this summed one entry per matching parameter KEY.
  const dataSourceParameterCount = dg.agentProfiles.reduce((acc, p) => acc + p.dataSources.length, 0);

  // Prefer the live catalog taxonomy; fall back to the sample structure.
  const taxonomy = liveTaxonomy ?? SAMPLE_TAXONOMY;
  const taxonomyLive = liveTaxonomy != null;

  // Taxonomy structure metrics derived from the active taxonomy
  const topCategories = taxonomy.length;
  const totalSubcategories = taxonomy.reduce((acc, n) => acc + (n.children?.length ?? 0), 0);
  const totalNodes = topCategories + totalSubcategories;
  const hierarchyDepth = treeDepth(taxonomy);
  const categoryChartData = taxonomy.map((n, i) => ({
    name: n.name,
    subcategories: n.children?.length ?? 0,
    color: TAXONOMY_COLORS[i % TAXONOMY_COLORS.length],
  }));

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <Link to="/govern/data" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
          ← Data Governance
        </Link>

        <div className="flex items-end justify-between mt-3 mb-8">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Data Taxonomy</h1>
              <span className="text-[9px] px-2 py-1 rounded bg-emerald-100 text-emerald-700 font-medium">Classification</span>
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              Hierarchical classification schemas for organizing content. Enable faceted navigation, consistent tagging, and category-aware retrieval.
            </p>
          </div>
        </div>

        {/* AVA REGISTRY COUNTS — badged, and relabelled for what they measure.
            This row carried NO BADGE OF ANY KIND, ten lines above a sibling row whose
            comment and gate exist precisely because the un-badged version "presented the
            fallback structure's 3 / 12 / 15 as a measurement". Two of its four sub-labels
            also misdescribed their numbers:

              "Using taxonomy" labelled the unfiltered `deployments.length`. A deployment
              carries NO taxonomy signal whatsoever — nothing on it says it uses a
              taxonomy, so the tile asserted a relationship no field expresses.

              "Tagged" labelled a sum of `dataSources.length` built by pushing one entry
              per deployment PARAMETER KEY matching s3/bucket/data_path. Nothing there is
              tagged by anything, and before the dedupe in `useDataGovernance` one bucket
              named by three parameters counted three times.

            These come from AVA's own deployment registry (DynamoDB), not from AWS, which
            is a different provenance from the Macie + Glue taxonomy below — so the badge
            names that source rather than reusing `taxonomyLive`. */}
        {!dg.loading && (
          <div className="mb-6">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900">AVA Registry</h3>
              {dg.error
                ? <MockDataBadge integration="AVA deployment + use-case registry" />
                : <LiveDataBadge source="AVA deployment registry" detail="Counted from AVA's own deployment and use-case records (DynamoDB). NOT an AWS read, and NOT a taxonomy tag — see each tile's sub-label for what it measures." />}
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Business Domains</div>
                <div className="text-2xl font-semibold mt-1 text-emerald-600">{domains.length}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">distinct non-empty domains on use cases</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Use Cases</div>
                <div className="text-2xl font-semibold mt-1 text-blue-600">{categorizedUseCases}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">of {dg.useCaseRequirements.length} carry a business domain</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Agents</div>
                <div className="text-2xl font-semibold mt-1 text-violet-600">{dg.summary.totalAgents}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">deployments in the registry</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Data Sources</div>
                <div className="text-2xl font-semibold mt-1 text-amber-600">{dataSourceParameterCount}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">distinct paths in deployment parameters, not a tag</div>
              </div>
            </div>
          </div>
        )}

        {/* Taxonomy Structure KPIs — derived from whichever taxonomy is active, so
            they take the SAME Live/Mock gate as the panels below. Un-badged, this
            row presented the fallback structure's 3 / 12 / 15 as a measurement of
            the reader's catalog whenever the live fetch came back empty. */}
        <div className="mb-6">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-sm font-semibold text-slate-900">Taxonomy Structure</h3>
            {taxonomyLive
              ? <LiveDataBadge source="Macie + Glue" detail="Counted from the live taxonomy: Glue data domains + Macie sensitivity categories" />
              : <MockDataBadge />}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <StatCard label="Categories" value={topCategories} variant="success" sub="top-level facets" />
            <StatCard label="Subcategories" value={totalSubcategories} variant="info" sub="child terms" />
            <StatCard label="Total Nodes" value={totalNodes} variant="default" sub="in classification tree" />
            <StatCard label="Hierarchy Depth" value={hierarchyDepth} variant="muted" sub="levels deep" />
          </div>
        </div>

        {/* Taxonomy Distribution Chart */}
        <div className="bg-white rounded-xl border border-slate-200 p-5 mb-6">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900">Subcategories per Top-Level Facet</h3>
            {taxonomyLive
              ? <LiveDataBadge source="Macie + Glue" detail="Live sensitivity categories (Macie) and data domains (Glue)" />
              : <MockDataBadge />}
          </div>
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={categoryChartData} margin={{ left: 4, right: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
              <XAxis dataKey="name" tick={{ fill: '#94a3b8', fontSize: 11 }} />
              <YAxis allowDecimals={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="subcategories" name="Subcategories" radius={[4, 4, 0, 0]}>
                {categoryChartData.map(d => <Cell key={d.name} fill={d.color} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>

        {/* Concept Explainer */}
        <div className="bg-gradient-to-br from-emerald-50 to-green-50 rounded-xl border border-emerald-200/60 p-6 mb-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div>
              <h2 className="text-sm font-semibold text-emerald-900 mb-3">What is a Taxonomy?</h2>
              <p className="text-sm text-slate-700 mb-4">
                A taxonomy is a <strong>hierarchical classification system</strong> that organizes information into
                parent-child relationships. Unlike ontologies (which capture rich semantic relationships), taxonomies
                focus on categorization and navigation.
              </p>
              <div className="space-y-2 text-sm text-slate-600">
                <div className="flex items-start gap-2">
                  <span className="text-emerald-500">+</span>
                  <span>Consistent categorization across teams and systems</span>
                </div>
                <div className="flex items-start gap-2">
                  <span className="text-emerald-500">+</span>
                  <span>Enables faceted navigation and drill-down interfaces</span>
                </div>
                <div className="flex items-start gap-2">
                  <span className="text-emerald-500">+</span>
                  <span>Improves RAG retrieval with category-aware chunking</span>
                </div>
              </div>
            </div>
            <div>
              <h2 className="text-sm font-semibold text-emerald-900 mb-3">Best For</h2>
              <div className="space-y-2">
                <div className="p-3 bg-white rounded-lg border border-emerald-200">
                  <div className="text-xs font-semibold text-emerald-800 mb-1">Navigation</div>
                  <p className="text-[11px] text-slate-600">Help users browse and find content in a structured way</p>
                </div>
                <div className="p-3 bg-white rounded-lg border border-emerald-200">
                  <div className="text-xs font-semibold text-emerald-800 mb-1">Tagging</div>
                  <p className="text-[11px] text-slate-600">Consistent labeling across documents and data sources</p>
                </div>
                <div className="p-3 bg-white rounded-lg border border-emerald-200">
                  <div className="text-xs font-semibold text-emerald-800 mb-1">Filtering</div>
                  <p className="text-[11px] text-slate-600">Enable faceted search and drill-down interfaces</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Taxonomy Browser + Use Cases */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-900">Taxonomy Browser</div>
              {taxonomyLive
                ? <LiveDataBadge source="Macie + Glue" detail="Live data classification from Macie sensitivity + Glue domains" />
                : <MockDataBadge />}
            </div>
            <div className="p-4 max-h-[350px] overflow-y-auto">
              <TaxonomyTree key={taxonomyLive ? 'live' : 'sample'} nodes={taxonomy} useCases={dg.useCaseRequirements} preferNodeCount={taxonomyLive} />
            </div>
            {/* The exclusion, stated at panel scope. The per-row "unknown" chip says WHICH
                domains have no readable table count; this says that the Data Domains total
                above is therefore a floor. `> 0` is safe here: the state is only ever set
                when at least one row was null. */}
            {domainCountGap && domainCountGap.unknown > 0 && (
              <div className="px-4 pb-3 -mt-1 text-[10px] text-slate-500 leading-snug flex items-start gap-1">
                <Icon name="information-circle" className="w-3 h-3 mt-px shrink-0 text-slate-400" strokeWidth={2} />
                <span>
                  {domainCountGap.unknown} of {domainCountGap.attempted} Glue domains report an
                  unknown table count (the <code className="text-slate-600">glue:GetTables</code> call
                  was refused), so the domain total is a floor, not a count. Those rows are
                  excluded rather than counted as zero.
                </span>
              </div>
            )}
          </div>

          {/* Use Cases by Domain */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-900">Use Cases by Domain</div>
              {/* Gated on the feed. Same defect and same fix as the Connected Use Cases
                  panel on `/govern/data/ontology`: an unconditional green badge over an
                  empty array that `useDataGovernance` substitutes for a failed
                  `prioritizationApi` read, while `/govern/data/glossary` renders 10 from
                  the identical field. */}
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
            <div className="p-4 max-h-[350px] overflow-y-auto">
              {useCases === 'loading' ? (
                <div className="text-center py-6">
                  <div className="w-6 h-6 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin mx-auto mb-2" />
                  <div className="text-sm text-slate-500">Reading the use-case register…</div>
                </div>
              ) : useCases === 'unreadable' ? (
                /* Unknown, not zero — and so no "Create Use Case" prompt. */
                <div className="text-center py-6">
                  <Icon name="exclamation-triangle" className="w-8 h-8 text-amber-400 mx-auto mb-2" />
                  <div className="text-sm font-medium text-slate-600">Could not read use cases</div>
                  <div className="text-xs text-slate-400 mb-3">
                    The AVA prioritization service did not answer, so the domain breakdown is unavailable.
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
                  <div className="text-xs text-slate-400 mb-3">Register use cases to see them categorized by domain</div>
                  <Link to="/use-cases" className="text-xs px-3 py-1.5 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700">
                    Create Use Case
                  </Link>
                </div>
              ) : (
                <div className="space-y-3">
                  {domains.map(domain => {
                    const domainUseCases = dg.useCaseRequirements.filter(uc => uc.businessDomain === domain);
                    return (
                      <div key={domain} className="border border-slate-200 rounded-lg overflow-hidden">
                        <div className="px-3 py-2 bg-slate-50 flex items-center justify-between">
                          <span className="text-xs font-semibold text-slate-700">{domain}</span>
                          <span className="text-[10px] px-1.5 py-0.5 bg-emerald-100 text-emerald-700 rounded">{domainUseCases.length}</span>
                        </div>
                        <div className="divide-y divide-slate-100">
                          {domainUseCases.slice(0, 3).map(uc => (
                            <div key={uc.useCaseId} className="px-3 py-2 flex items-center justify-between">
                              <span className="text-xs text-slate-700">{uc.useCaseName}</span>
                              <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                                uc.status === 'Production' ? 'bg-emerald-100 text-emerald-700' :
                                uc.status === 'Pilot' ? 'bg-blue-100 text-blue-700' :
                                'bg-slate-100 text-slate-600'
                              }`}>{uc.status}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* How AVA Uses Taxonomy */}
        <div className="bg-gradient-to-br from-violet-50 to-indigo-50 rounded-xl border border-violet-200/60 p-5 mb-6">
          <div className="flex items-center gap-2 mb-3">
            <span className="text-sm font-semibold text-violet-900">How AVA Uses Your Taxonomy</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-medium">AVA Platform</span>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="p-3 bg-white rounded-lg border border-violet-200">
              <div className="text-xs font-semibold text-violet-800 mb-1">Use Case Classification</div>
              <p className="text-[11px] text-slate-600">
                AVA uses taxonomy to categorize use cases by business domain, enabling portfolio views
                and governance policies scoped to specific categories.
              </p>
            </div>
            <div className="p-3 bg-white rounded-lg border border-violet-200">
              <div className="text-xs font-semibold text-violet-800 mb-1">Knowledge Base Chunking</div>
              <p className="text-[11px] text-slate-600">
                When ingesting documents, AVA applies taxonomy tags to chunks. Agents can filter
                retrieval by category for more relevant responses.
              </p>
            </div>
            <div className="p-3 bg-white rounded-lg border border-violet-200">
              <div className="text-xs font-semibold text-violet-800 mb-1">Guardrail Scoping</div>
              <p className="text-[11px] text-slate-600">
                Apply different guardrail policies based on content category. Finance content may require
                stricter controls than general documentation.
              </p>
            </div>
          </div>
        </div>

        {/* AWS Services */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 mb-6">
          <div className="flex items-center gap-2 mb-3">
            <span className="text-sm font-semibold text-slate-900">AWS Services for Taxonomy</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium">AWS</span>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
              <div className="text-xs font-semibold text-slate-800 mb-1">Amazon Comprehend</div>
              <p className="text-[10px] text-slate-600 mb-2">Auto-classify documents using custom classifiers trained on your taxonomy categories.</p>
              <a href="https://aws.amazon.com/comprehend/" target="_blank" rel="noopener noreferrer" className="text-[9px] text-blue-600 hover:underline">Learn more →</a>
            </div>
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
              <div className="text-xs font-semibold text-slate-800 mb-1">Amazon Kendra</div>
              <p className="text-[10px] text-slate-600 mb-2">Faceted search powered by taxonomy. Enable drill-down navigation in enterprise search.</p>
              <a href="https://aws.amazon.com/kendra/" target="_blank" rel="noopener noreferrer" className="text-[9px] text-blue-600 hover:underline">Learn more →</a>
            </div>
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
              <div className="text-xs font-semibold text-slate-800 mb-1">Amazon Bedrock KB Metadata</div>
              <p className="text-[10px] text-slate-600 mb-2">Attach taxonomy tags as metadata filters for scoped RAG retrieval.</p>
              <a href="https://aws.amazon.com/bedrock/knowledge-bases/" target="_blank" rel="noopener noreferrer" className="text-[9px] text-blue-600 hover:underline">Learn more →</a>
            </div>
          </div>
        </div>

        {/* Get Started */}
        <div className="bg-slate-50 rounded-xl border border-slate-200 p-5">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 rounded-lg bg-emerald-500 flex items-center justify-center text-white">
              <Icon name="folder" className="w-5 h-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-900">Build Your Taxonomy</div>
              <div className="text-xs text-slate-500">Create hierarchical classifications for your content</div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => flashToast('Category creation wizard coming soon')}
              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium rounded-lg transition-colors"
            >
              Create Category
            </button>
            <button
              onClick={() => flashToast('CSV import will allow bulk taxonomy upload')}
              className="px-3 py-1.5 bg-white border border-slate-300 hover:border-slate-400 text-slate-700 text-xs font-medium rounded-lg transition-colors"
            >
              Import from CSV
            </button>
            <Link
              to="/use-cases"
              className="px-3 py-1.5 bg-white border border-slate-300 hover:border-slate-400 text-slate-700 text-xs font-medium rounded-lg transition-colors"
            >
              View Use Cases
            </Link>
            <Link
              to="/capabilities/knowledge"
              className="px-3 py-1.5 bg-white border border-slate-300 hover:border-slate-400 text-slate-700 text-xs font-medium rounded-lg transition-colors"
            >
              Tag Knowledge Base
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
