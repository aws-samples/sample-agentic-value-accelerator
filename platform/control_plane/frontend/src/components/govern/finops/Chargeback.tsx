/**
 * Chargeback - attribute agent/AI spend back to the business units that incur it.
 *
 * Grounded, in priority order:
 *  1. LIVE   - AWS Cost-by-Tag (CE GroupBy=TAG on a business-dimension tag). This
 *              is the REAL chargeback source: spend that carries the Plan taxonomy
 *              tag, split by value. Untagged spend is shown honestly as unallocated.
 *  2. COMPUTED - real per-use-case metered spend (Build→FinOps loop) rolled up by
 *              the use case's business domain when no tagged infra spend exists yet.
 *  3. MOCK   - illustrative CHARGEBACK_STATEMENT when neither is available.
 *
 * Chargeback vs showback: until finance signs off, this is a showback preview.
 */
import { useEffect, useMemo, useState } from 'react';
import { useGovernanceAggregator } from '../useGovernanceAggregator';
import { useAwsUseCaseSpend } from '../useAwsCost';
import { governCostApi, type AwsCostTagBreakdown, type AwsTagKeysResponse } from '../../../api/client';
import { CHARGEBACK_STATEMENT } from '../mockData';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import WindowUndeterminedNotice from './WindowUndeterminedNotice';

type Source = 'live' | 'computed' | 'mock';

interface ChargebackLine {
  label: string;
  cost: number;
  /**
   * Set only when this line could NOT be attributed to a business domain, and carries the
   * server's own reason verbatim. Rendered, not swallowed: the Unattributed bucket holds
   * two different facts (a use case with a blank business_domain vs. a billing token that
   * resolved to no registered use case at all) and they need different operator fixes.
   */
  note?: string;
}
interface ChargebackGroup { bu: string; total: number; items: ChargebackLine[]; }

/** Counts for the computed path's unattributed remainder, so the UI can state it. */
interface UnresolvedSummary { count: number; cost: number; rowCount: number; }

const usd = (n: number) => `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usd0 = (n: number) => `$${Math.round(n).toLocaleString()}`;

const BAR_COLORS = ['#6366f1', '#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#ef4444', '#14b8a6', '#ec4899'];

// Default tag key for chargeback attribution (can be changed via selector)
const DEFAULT_TAG_KEY = 'business-unit';

/**
 * The bucket a spend row lands in when no business domain resolves for it. Named once so
 * the grouping key and the UI's explanation of that group cannot drift apart.
 */
const UNATTRIBUTED_BU = 'Unattributed';

export default function Chargeback() {
  const { useCases } = useGovernanceAggregator();
  const { loading: spendLoading, data: spend } = useAwsUseCaseSpend(30);

  // Available tag keys from Cost Explorer
  const [tagKeys, setTagKeys] = useState<AwsTagKeysResponse | null>(null);
  const [selectedTagKey, setSelectedTagKey] = useState(DEFAULT_TAG_KEY);

  useEffect(() => {
    let cancelled = false;
    governCostApi.tagKeys()
      .then(d => { if (!cancelled) setTagKeys(d); })
      .catch(() => { if (!cancelled) setTagKeys(null); });
    return () => { cancelled = true; };
  }, []);

  // Live Cost-by-Tag on the selected tag dimension (the real chargeback feed).
  const [tagData, setTagData] = useState<AwsCostTagBreakdown | null>(null);
  const [tagLoading, setTagLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setTagLoading(true);
    governCostApi.byTag(selectedTagKey, 3)
      .then(d => { if (!cancelled) { setTagData(d); setTagLoading(false); } })
      .catch(() => { if (!cancelled) { setTagData(null); setTagLoading(false); } });
    return () => { cancelled = true; };
  }, [selectedTagKey]);

  const { groups, source, unallocated, unresolved } = useMemo<{
    groups: ChargebackGroup[]; source: Source; unallocated: number; unresolved: UnresolvedSummary;
  }>(() => {
    const noUnresolved: UnresolvedSummary = { count: 0, cost: 0, rowCount: 0 };

    // 1) LIVE - tagged infra spend, split by business-unit tag value.
    if (tagData?.live && tagData.tagged_total > 0) {
      const g = tagData.by_value.map((v): ChargebackGroup => ({
        bu: v.value, total: v.amount, items: [{ label: 'Tagged AWS spend', cost: v.amount }],
      })).sort((a, b) => b.total - a.total);
      return { groups: g, source: 'live', unallocated: tagData.untagged_total, unresolved: noUnresolved };
    }

    // 2) COMPUTED - real per-use-case metered spend rolled up by business domain.
    if (spend?.live && spend.by_use_case.length > 0) {
      // ── Join on the resolved ANCHOR, not on the billing token ──
      //
      // WRONG BEFORE: `domainOf.get(u.use_case_id)`. `domainOf` is keyed on a REGISTERED
      // use case id (`uc-<10hex>`), while `u.use_case_id` on a spend row is the FOUNDRY
      // SLUG the money was recorded under — the backend states this outright
      // (govern_cost_service: "`use_case_id` / `foundry_slug` is the token the money was
      // recorded under"). The two namespaces are disjoint, so the lookup missed on EVERY
      // row: 100% of the dollars fell into 'Unattributed' while the header still badged
      // the view 'Computed'. A chargeback statement that attributed nothing was presented
      // as an attribution, and nothing in the UI said the join had failed.
      //
      // The backend already resolves the anchor per row and ships it as
      // `scope_use_case_id`, set ONLY when exactly one registered use case claims the slug
      // (no sentinel, no guess). Join on that, and count what is left over so the UI can
      // name it instead of absorbing it.
      const domainOf = new Map(useCases.map(uc => [uc.use_case_id, uc.business_domain || UNATTRIBUTED_BU]));
      const byBu = new Map<string, ChargebackLine[]>();
      let unresolvedCount = 0;
      let unresolvedCost = 0;
      for (const u of spend.by_use_case) {
        const anchor = u.scope_use_case_id;
        const domain = anchor ? domainOf.get(anchor) : undefined;
        // A row is attributed only when the server resolved an anchor AND that anchor is a
        // use case this page actually loaded. Both misses are tracked, with the reason, so
        // the remainder is a stated figure rather than a silent bucket.
        let note: string | undefined;
        if (!domain) {
          unresolvedCount++;
          unresolvedCost += u.total_cost_usd;
          note = anchor
            // The server DID resolve an anchor; the use-case list on this page does not
            // contain it. That is this page's gap, not the resolver's, so say so.
            ? `Billed under Foundry slug "${u.use_case_id}". The server resolved it to registered use case ${anchor}, which is not in the use-case list loaded here.`
            // No anchor. The server's own note is mandatory in this case, so prefer it
            // verbatim over anything restated here.
            : (u.scope_note
              ?? `Billed under Foundry slug "${u.use_case_id}", which the server could not resolve to exactly one registered use case.`);
        }
        const bu = domain ?? UNATTRIBUTED_BU;
        if (!byBu.has(bu)) byBu.set(bu, []);
        byBu.get(bu)!.push({ label: u.use_case_id, cost: u.total_cost_usd, note });
      }
      const g = [...byBu.entries()].map(([bu, items]): ChargebackGroup => ({
        bu, items: items.sort((a, b) => b.cost - a.cost), total: items.reduce((s, it) => s + it.cost, 0),
      })).sort((a, b) => b.total - a.total);
      return {
        groups: g, source: 'computed', unallocated: 0,
        unresolved: { count: unresolvedCount, cost: unresolvedCost, rowCount: spend.by_use_case.length },
      };
    }

    // 3) MOCK.
    const g = CHARGEBACK_STATEMENT.map((c): ChargebackGroup => ({
      bu: c.bu, total: c.total, items: c.items.map(it => ({ label: it.useCase, cost: it.cost })),
    }));
    return { groups: g, source: 'mock', unallocated: 0, unresolved: noUnresolved };
  }, [tagData, spend, useCases]);

  const total = useMemo(() => groups.reduce((s, g) => s + g.total, 0), [groups]);
  const grandTotal = total + unallocated;

  // Available active tag keys for the selector
  const activeTagKeys = useMemo(() => {
    if (!tagKeys?.keys) return [];
    return tagKeys.keys.filter(k => k.active).map(k => k.key);
  }, [tagKeys]);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between flex-wrap gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-slate-900">Chargeback</h2>
            {source === 'live' && <LiveDataBadge />}
            {source === 'computed' && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 uppercase tracking-wide">Computed</span>}
            {source === 'mock' && <MockDataBadge integration="Activate a cost-allocation tag (or deploy metered agents) to populate real chargeback" />}
          </div>
          <p className="text-sm text-slate-500">
            {source === 'live'
              ? `Real AWS spend attributed by the ${selectedTagKey} cost-allocation tag, trailing 3 months.`
              : source === 'computed'
              ? 'Real metered agent spend rolled up by each use case business domain, trailing 30 days.'
              : 'Showback preview - illustrative attribution pending cost-allocation tags & finance sign-off.'}
          </p>
          {/* The attribution rate is stated up front, next to the 'Computed' badge, because
              the badge is a claim about the join and the join can partially fail. The old
              view asserted 'Computed' with a 0% attribution rate and said nothing. */}
          {source === 'computed' && unresolved.rowCount > 0 && (
            <p className="text-[11px] text-slate-500 mt-1">
              {unresolved.count === 0
                ? `All ${unresolved.rowCount} metered spend row(s) resolved to a registered use case.`
                : `${unresolved.rowCount - unresolved.count} of ${unresolved.rowCount} metered spend row(s) resolved to a registered use case. ${usd0(unresolved.cost)} is unattributed because the server could not resolve the billing token it was recorded under - see the ${UNATTRIBUTED_BU} group below.`}
            </p>
          )}
        </div>
        <div className="flex flex-col items-end gap-2">
          {/* Tag key selector - only show when we have live tag keys or live data */}
          {(tagKeys?.discovered || source === 'live') && activeTagKeys.length > 0 && (
            <select
              value={selectedTagKey}
              onChange={e => setSelectedTagKey(e.target.value)}
              className="text-xs border border-slate-200 rounded px-2 py-1 bg-white text-slate-700 focus:outline-none focus:ring-1 focus:ring-indigo-500"
              disabled={tagLoading}
            >
              {activeTagKeys.map(k => (
                <option key={k} value={k}>{k}</option>
              ))}
              {!activeTagKeys.includes(selectedTagKey) && (
                <option value={selectedTagKey}>{selectedTagKey}</option>
              )}
            </select>
          )}
          <div className="text-right">
            <div className="text-sm font-semibold text-slate-900 tabular-nums">
              {/* "Total (floor)" on the computed arm when the spend store had rows it could
                  not place in the window. `=== true`, because `undefined` from an older
                  server is not a claim that the figure is complete. */}
              {source === 'computed' && spend?.total_is_floor === true ? 'Total (floor)' : 'Total'}: {usd(total)}
            </div>
            {source === 'live' && <div className="text-[11px] text-slate-400">{Math.round((total / (grandTotal || 1)) * 100)}% of spend allocated</div>}
          </div>
        </div>
      </div>

      {/* The WINDOW remainder, which is a different fact from the ATTRIBUTION remainder the
          `Unattributed` group below already states. Attribution asks which business unit a
          measured dollar belongs to; this asks whether a stored row belongs in the 30-day
          period at all. Rendered only on the `computed` arm, because that is the only arm
          built from the spend store - attaching its census to the Cost-Explorer-tag arm
          would be borrowing one payload's caveat for another payload's number. */}
      {source === 'computed' && (
        <WindowUndeterminedNotice data={spend} loading={spendLoading} total={total} />
      )}

      {/* Allocation share bar */}
      {grandTotal > 0 && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="flex h-3 rounded-full overflow-hidden bg-slate-100">
            {groups.map((g, i) => (
              <div key={g.bu} style={{ width: `${(g.total / grandTotal) * 100}%`, background: BAR_COLORS[i % BAR_COLORS.length] }} title={`${g.bu}: ${usd(g.total)}`} />
            ))}
            {unallocated > 0 && <div style={{ width: `${(unallocated / grandTotal) * 100}%` }} className="bg-slate-200" title={`Unallocated: ${usd(unallocated)}`} />}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-[11px]">
            {groups.map((g, i) => (
              <span key={g.bu} className="flex items-center gap-1.5 text-slate-600">
                <span className="w-2 h-2 rounded-full" style={{ background: BAR_COLORS[i % BAR_COLORS.length] }} />{g.bu} <span className="text-slate-400 tabular-nums">{usd0(g.total)}</span>
              </span>
            ))}
            {unallocated > 0 && (
              <span className="flex items-center gap-1.5 text-slate-500">
                <span className="w-2 h-2 rounded-full bg-slate-300" />Unallocated <span className="text-slate-400 tabular-nums">{usd0(unallocated)}</span>
              </span>
            )}
          </div>
        </div>
      )}

      {/* Per-BU statement */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
        <div className="space-y-3">
          {groups.map((g, i) => (
            <div key={g.bu} className="border border-slate-100 rounded-lg p-3">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full" style={{ background: BAR_COLORS[i % BAR_COLORS.length] }} />
                  <div className="text-sm font-semibold text-slate-900">{g.bu}</div>
                </div>
                <div className="text-sm font-semibold text-slate-900 tabular-nums">{usd(g.total)}</div>
              </div>
              <div className="space-y-1">
                {g.items.map(it => (
                  <div key={it.label} className="flex items-center justify-between text-xs pl-2">
                    {/* A line with a `note` reached this group because its attribution could
                        not be resolved, not because it belongs here. The reason is the
                        server's and is shown on hover rather than collapsed into the label. */}
                    <span className={it.note ? 'text-slate-400 italic' : 'text-slate-500'} title={it.note}>
                      · {it.label}{it.note ? ' (unresolved)' : ''}
                    </span>
                    <span className="text-slate-700 tabular-nums">{usd(it.cost)}</span>
                  </div>
                ))}
              </div>
              {/* The Unattributed bucket is not self-explanatory: it mixes use cases with a
                  blank business_domain and spend whose billing token resolved to no
                  registered use case at all. Name the second case and its operator fix here
                  so the group cannot be read as "a business unit called Unattributed". */}
              {g.bu === UNATTRIBUTED_BU && unresolved.count > 0 && (
                <div className="text-[11px] text-slate-500 mt-2 pt-2 border-t border-dashed border-slate-200">
                  {unresolved.count} of {unresolved.rowCount} metered row(s), {usd(unresolved.cost)}, could not be
                  attributed to a business domain: the server resolved no single registered use case for the Foundry
                  slug the spend was recorded under. This is measured absence, not missing data - attribute it by
                  setting a registered use case's foundry_slug to that token, or by correcting the token on the deploy
                  request that created the gateway key.
                </div>
              )}
            </div>
          ))}
          {unallocated > 0 && (
            <div className="border border-dashed border-slate-200 rounded-lg p-3 bg-slate-50/50">
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium text-slate-600">Unallocated (untagged spend)</div>
                <div className="text-sm font-semibold text-slate-600 tabular-nums">{usd(unallocated)}</div>
              </div>
              <div className="text-[11px] text-slate-400 mt-1">
                Spend not carrying the {selectedTagKey} tag yet. Tag resources at deploy time (Build) so it attributes here.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
