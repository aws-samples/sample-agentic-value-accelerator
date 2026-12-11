import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { prioritizationApi } from '../api/client';
import type {
  BusinessCaseRequirement,
  UseCase,
  UseCaseCreate,
  UseCaseLifecycleJoinResponse,
  UseCaseLifecycleJoinRow,
} from '../api/client';
import { useCaseStore, type Source, type UseCaseSaveResult } from './prioritization/store';
import { verdictColor } from './prioritization/scoring';
import { AI_TYPES, STATUSES } from './prioritization/types';
import UseCaseDrawer from './prioritization/UseCaseDrawer';
import ValueCostReport from './prioritization/ValueCostReport';
import ConfirmDialog from './ConfirmDialog';
import { Icon } from './govern/icons';
import type { IconName } from './govern/icons';
import ExportReportButton from './ExportReportButton';
import { buildUseCaseReport } from './prioritization/report';

type SortKey = 'composite' | 'risk' | 'readiness' | 'updated' | 'name';

/* ───────────────── the governed stage and the business case, on Plan's table ─────────────
 *
 * WHAT THIS ADDS AND WHY IT IS TWO REQUESTS. A use case could not be identified through its
 * lifecycle from Plan: this table had NO reference to the governed lifecycle stage and none
 * at all to a business case, so the one screen where a use case is created and ranked could
 * not say where governance had taken it or whether the justification REQ-05 asks for exists.
 * `GET /prioritization/lifecycle-join` answers both, and it is fetched ALONGSIDE
 * `useCaseStore.list()` rather than replacing it - if the join fails, every Plan row still
 * renders and only these two columns degrade.
 *
 * A FAILED READ IS A THIRD STATE, NOT AN ABSENCE. "registered at stage X", "no lifecycle
 * record exists" and "the lifecycle store could not be read" are three different facts, and
 * the last must never draw as the second: that would manufacture a governance finding out of
 * a DynamoDB error. Same for the business case. So `JoinCell` has `reading` / `not-read` /
 * `joined` arms, and the joined arm defers to the row's own `stage_state` /
 * `business_case` / `business_case_requirement`, each of which carries its own third value.
 */
type JoinState =
  | { kind: 'reading' }
  | { kind: 'failed'; reason: string }
  | { kind: 'ok'; response: UseCaseLifecycleJoinResponse };

/** What the two joined columns can say about ONE Plan row. */
type JoinCell =
  | { kind: 'reading' }
  | { kind: 'not-read'; why: string }
  | { kind: 'joined'; row: UseCaseLifecycleJoinRow };

/**
 * The cell state for one use case. The `not-read` arm has THREE causes and they are reported
 * with different sentences, because "the request failed", "the join could not read the
 * use-case table" and "this row was not in the join's population" are different things for a
 * reader to do something about - and none of them is "this use case is not in governance".
 */
function joinCellFor(
  state: JoinState,
  byUseCase: Map<string, UseCaseLifecycleJoinRow>,
  useCaseId: string,
): JoinCell {
  if (state.kind === 'reading') return { kind: 'reading' };
  if (state.kind === 'failed') return { kind: 'not-read', why: state.reason };
  const row = byUseCase.get(useCaseId);
  if (row) return { kind: 'joined', row };
  if (!state.response.plan.live) {
    return {
      kind: 'not-read',
      why:
        'The join could not read the use-case table, so it published no rows at all and '
        + 'this use case was never looked up. Nothing here is a statement about its '
        + 'governance.',
    };
  }
  return {
    kind: 'not-read',
    why:
      'This use case is not in the join\'s own read of the use-case table - it was probably '
      + 'created after that read, or this row came from the offline copy. Refresh to join it; '
      + 'this is not a statement that it is outside governance.',
  };
}

/**
 * The six REQ-05 verdicts, rendered. A TOTAL `Record`, so a seventh value on the wire does
 * not compile until somebody decides how it reads - the backend publishes six and the
 * `unknown` one exists precisely because a store can fail.
 *
 * `missing-past-gate` IS DELIBERATELY THE STRONGEST OF THE SIX (rose, bold, ringed). It is
 * the only value on this axis that is a control FINDING rather than a status: the use case
 * advanced past the gate REQ-05 sits on without the justification that gate asks for, which
 * is possible because a transition is checked against the transition table and never against
 * the requirement gate. The expected absences - `not-needed-yet` at a pre-governance stage,
 * `not-applicable` at a terminal one - are deliberately the quietest, or this column would
 * accuse every idea in the funnel of missing paperwork nobody owes yet.
 */
const REQUIREMENT_META: Record<
  BusinessCaseRequirement,
  { label: string; className: string; icon: IconName }
> = {
  'attached': {
    label: 'Attached',
    className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    icon: 'check-circle',
  },
  'not-needed-yet': {
    label: 'Not needed yet',
    className: 'bg-slate-50 text-slate-600 border-slate-200',
    icon: 'minus-circle',
  },
  'needed-to-advance': {
    label: 'Needed to advance',
    className: 'bg-amber-50 text-amber-800 border-amber-300',
    icon: 'clock',
  },
  'missing-past-gate': {
    label: 'Missing · past the gate',
    className: 'bg-rose-50 text-rose-800 border-rose-400 ring-1 ring-rose-200 font-bold',
    icon: 'shield-exclamation',
  },
  'not-applicable': {
    label: 'Not applicable',
    className: 'bg-slate-50 text-slate-500 border-slate-200 border-dashed',
    icon: 'no-symbol',
  },
  'unknown': {
    label: 'Not read',
    className: 'bg-amber-50/60 text-amber-700 border-amber-200 border-dashed',
    icon: 'eye-slash',
  },
};

export default function Prioritization({ embedded = false }: { embedded?: boolean } = {}) {
  const [items, setItems] = useState<UseCase[]>([]);
  const [source, setSource] = useState<Source>('api');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<UseCase | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<UseCase | null>(null);
  const [reportOpen, setReportOpen] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [filterAi, setFilterAi] = useState<string>('all');
  const [filterStatus, setFilterStatus] = useState<string>('all');
  const [filterVerdict, setFilterVerdict] = useState<string>('all');
  const [sortKey, setSortKey] = useState<SortKey>('composite');
  const [sortDesc, setSortDesc] = useState(true);

  /* The governed stage + business case for every row. Its own state, its own failure, so a
   * Govern store being down cannot empty Plan's table or block it from rendering. */
  const [joinState, setJoinState] = useState<JoinState>({ kind: 'reading' });

  const refresh = async () => {
    setLoading(true);
    setJoinState({ kind: 'reading' });
    // FIRED TOGETHER, SETTLED SEPARATELY. The join is not awaited before the list renders -
    // it resolves into its own state and the two columns fill in - and its rejection is
    // handled here rather than propagating, so a 500 on the join cannot reach the catch
    // below and be reported as "failed to load use cases".
    const joining = prioritizationApi
      .lifecycleJoin()
      .then((response) => setJoinState({ kind: 'ok', response }))
      .catch((e: any) =>
        setJoinState({
          kind: 'failed',
          reason:
            'The governed-stage and business-case join could not be read'
            + (e?.message ? ` (${e.message})` : '')
            + '. Both columns therefore say NOT READ: this is an outage on that read, and '
            + 'says nothing about whether these use cases are in governance.',
        }),
      );
    try {
      const res = await useCaseStore.list();
      setItems(res.items);
      setSource(res.source);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Failed to load');
    } finally {
      setLoading(false);
    }
    void joining;
  };

  useEffect(() => { refresh(); }, []);

  const handleCreate = () => { setEditing(null); setDrawerOpen(true); };
  const handleEdit = (uc: UseCase) => { setEditing(uc); setDrawerOpen(true); };

  /* ──────────────────────── `?record=<use_case_id>` ────────────────────────
   *
   * THE LINK EXISTED AND THE ID WAS DISCARDED. `UseCasesHub.tsx:22` branches on
   * `params.has('record')` to select the Prioritize tab, and NOTHING read the value - so a
   * deep link carrying a use-case id landed on the right tab with the wrong (or no) row
   * selected, and the user had to find it by hand in the table.
   *
   * It is not a dead parameter. `transformation_value_model/EntityDetail.tsx:110` navigates
   * to `/use-cases?record=${created.use_case_id}` IMMEDIATELY AFTER creating a use case from
   * a catalog entity, which is the exact moment the user expects to land on the thing they
   * just made. `FinOps.tsx` even documents the defect in passing ("`/use-cases?record=` only
   * selects a tab; nothing consumes the value") as the reason it removed a DIFFERENT link,
   * while leaving this one live.
   *
   * A URL MAY PRESELECT. A URL MAY NEVER ACT. Opening the drawer is preselection: the drawer
   * requires an explicit submit, so nothing is written by arriving here. That is the same
   * doctrine `govern/ActOnAgentLink.tsx` and `agentDeepLinkResolve.ts` already state, reused
   * rather than reinvented.
   *
   * ONE-SHOT, VIA A REF, AND THAT IS LOAD-BEARING. Without it the effect reopens the drawer
   * every time `items` changes - and `handleSubmit` calls `refresh()`, so saving would
   * immediately reopen the drawer on the row just saved, and closing it would reopen it
   * again. The user would be unable to leave. The ref records that this id has been honoured;
   * the param is also cleared on close so a reload does not resurrect it.
   *
   * AN UNRESOLVED ID IS REPORTED, NOT SWALLOWED. Here that genuinely means stale or deleted -
   * unlike the FinOps case, where the identifier was a Foundry slug that could NEVER match a
   * registry key, so the "no match" state blamed a stale link for a structural mismatch. This
   * id comes from the prioritization store's own namespace and is resolved against the rows
   * actually loaded, so "not found" is a true statement about the estate.
   */
  const [params, setParams] = useSearchParams();
  const requestedRecord = params.get('record');
  const honouredRecord = useRef<string | null>(null);
  const [recordNotFound, setRecordNotFound] = useState<string | null>(null);

  useEffect(() => {
    if (!requestedRecord || loading) return;
    if (honouredRecord.current === requestedRecord) return;
    honouredRecord.current = requestedRecord;
    const match = items.find(u => u.use_case_id === requestedRecord);
    if (match) {
      setRecordNotFound(null);
      handleEdit(match);
    } else {
      // Only a real miss once the list has actually loaded, which `loading` above guarantees.
      setRecordNotFound(requestedRecord);
    }
  }, [requestedRecord, loading, items]);

  /** Drop `?record=` so closing the drawer does not leave a param that reopens on reload. */
  const clearRecordParam = () => {
    if (!params.has('record')) return;
    const next = new URLSearchParams(params);
    next.delete('record');
    // `tab` is preserved: the hub derives the Prioritize tab from `record` OR `tab`, so
    // deleting the former without setting the latter would bounce the user to the catalog.
    if (!next.has('tab')) next.set('tab', 'prioritize');
    setParams(next, { replace: true });
  };

  /**
   * Save one use case and REPORT WHERE IT LANDED.
   *
   * The return value used to be `void`, and widening it is what lets the drawer's Score step
   * attach a risk-tier proposal to the record it just saved. Two fields, because two
   * different things can go wrong: `use_case_id` is the anchor the proposal is POSTed
   * against, and `source` says whether a SERVER record exists at all - `useCaseStore` falls
   * back to localStorage when the API does not answer, minting its own id and reporting
   * `local`. A caller that read the id alone would POST against an id the server has never
   * seen, and then report the use case as tiered.
   */
  const handleSubmit = async (req: UseCaseCreate, id?: string): Promise<UseCaseSaveResult> => {
    const res = id
      ? await useCaseStore.update(id, req)
      : await useCaseStore.create(req);
    setSource(res.source);
    await refresh();
    return { use_case_id: res.item.use_case_id, source: res.source };
  };

  const handleDeleteClick = (uc: UseCase) => {
    setConfirmDelete(uc);
  };

  const handleDeleteConfirm = async () => {
    if (!confirmDelete) return;
    const res = await useCaseStore.delete(confirmDelete.use_case_id);
    setSource(res.source);
    setConfirmDelete(null);
    await refresh();
  };

  const filtered = useMemo(() => {
    let xs = items;
    if (search.trim()) {
      const q = search.toLowerCase();
      xs = xs.filter(u =>
        u.name.toLowerCase().includes(q)
        || (u.description || '').toLowerCase().includes(q)
        || (u.business_domain || '').toLowerCase().includes(q)
      );
    }
    if (filterAi !== 'all') xs = xs.filter(u => u.ai_type === filterAi);
    if (filterStatus !== 'all') xs = xs.filter(u => u.status === filterStatus);
    if (filterVerdict !== 'all') xs = xs.filter(u => (u.computed?.go_no_go || '') === filterVerdict);

    const sorted = [...xs].sort((a, b) => {
      let av = 0, bv = 0;
      if (sortKey === 'composite') { av = a.computed?.composite ?? 0; bv = b.computed?.composite ?? 0; }
      else if (sortKey === 'risk') { av = a.computed?.risk_score ?? 0; bv = b.computed?.risk_score ?? 0; }
      else if (sortKey === 'readiness') { av = a.computed?.readiness_score ?? 0; bv = b.computed?.readiness_score ?? 0; }
      else if (sortKey === 'updated') { av = new Date(a.updated_at).getTime(); bv = new Date(b.updated_at).getTime(); }
      else if (sortKey === 'name') { return sortDesc ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name); }
      return sortDesc ? bv - av : av - bv;
    });
    return sorted;
  }, [items, search, filterAi, filterStatus, filterVerdict, sortKey, sortDesc]);

  const counts = useMemo(() => ({
    total: items.length,
    go: items.filter(u => u.computed?.go_no_go === 'GO').length,
    cond: items.filter(u => u.computed?.go_no_go === 'CONDITIONAL GO').length,
    no: items.filter(u => u.computed?.go_no_go === 'NO GO').length,
    avg: items.length ? round(items.reduce((s, u) => s + (u.computed?.composite ?? 0), 0) / items.length) : 0,
  }), [items]);

  /* Joined by `use_case_id`, the anchor both stores key on. A Map rather than a `.find()` per
   * row: the join is Plan's whole population, so the nested scan would be O(n²) on the one
   * table that grows. */
  const joinByUseCase = useMemo(() => {
    const m = new Map<string, UseCaseLifecycleJoinRow>();
    if (joinState.kind === 'ok') {
      for (const r of joinState.response.rows) m.set(r.use_case_id, r);
    }
    return m;
  }, [joinState]);

  const handlePrint = () => window.print();

  const activeFilters = useMemo(() => {
    const parts: string[] = [];
    if (search.trim()) parts.push(`Search: "${search.trim()}"`);
    if (filterAi !== 'all') parts.push(`AI type: ${filterAi}`);
    if (filterStatus !== 'all') parts.push(`Status: ${filterStatus}`);
    if (filterVerdict !== 'all') parts.push(`Verdict: ${filterVerdict}`);
    return parts.length ? parts.join(' · ') : 'No filters applied';
  }, [search, filterAi, filterStatus, filterVerdict]);

  return (
    <div className={embedded ? 'relative print-root' : 'min-h-[calc(100vh-4rem)] relative print-root'}>
      {!embedded && (
        <div className="absolute inset-0 pointer-events-none print:hidden" style={{
          background: 'radial-gradient(ellipse 80% 70% at 20% 50%, rgba(219,234,254,0.8) 0%, transparent 60%), radial-gradient(ellipse 60% 80% at 80% 40%, rgba(221,214,254,0.6) 0%, transparent 55%), radial-gradient(ellipse 50% 60% at 50% 80%, rgba(252,231,243,0.5) 0%, transparent 50%)',
          animation: 'gradientDrift 20s ease-in-out infinite',
        }} />
      )}

      <div className={embedded ? 'relative' : 'relative max-w-7xl mx-auto px-6 py-10'}>
        {/* Header — hidden in embedded (hub provides its own chrome) */}
        {!embedded && (
          <div className="mb-8 animate-fade-in print:hidden">
            <Link to="/plan" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">← Back to Plan</Link>
          </div>
        )}

        {/* Print-only header block (visible in print/PDF, hidden on screen) */}
        <div className="hidden print:block mb-6">
          <h1 className="text-2xl font-bold text-slate-900">Use Case Prioritization — Summary</h1>
          <div className="text-xs text-slate-600 mt-1">
            Generated {new Date().toLocaleString()} · {filtered.length} of {items.length} use cases · {activeFilters}
          </div>
          <div className="text-xs text-slate-600 mt-1">
            Total {counts.total} · Avg Composite {counts.avg.toFixed(2)} · GO {counts.go} · Conditional {counts.cond} · NO GO {counts.no}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-start sm:items-end justify-between gap-4 mb-8 print:hidden">
          <div>
            <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Use Case Prioritization</h1>
            <p className="text-slate-500 mt-2 max-w-2xl">
              Score, rank, and triage AI use cases against the AWS Enterprise AI Scoring Model. 25 weighted sub-criteria, Go/Conditional/No-Go gates, persisted to DynamoDB.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {source === 'local' && (
              <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-full uppercase tracking-wider">
                Offline · localStorage
              </span>
            )}
            <button
              onClick={refresh}
              className="px-3.5 py-2 bg-white text-slate-700 text-xs font-semibold rounded-lg border border-slate-200 hover:border-blue-300 hover:text-blue-600 transition-all"
            >
              Refresh
            </button>
            <button
              onClick={() => setReportOpen(true)}
              title="Open Value vs. Cost quadrant report"
              className="px-3.5 py-2 bg-white text-slate-700 text-xs font-semibold rounded-lg border border-slate-200 hover:border-violet-300 hover:text-violet-600 transition-all inline-flex items-center gap-1.5"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z" />
              </svg>
              Report
            </button>
            <button
              onClick={handlePrint}
              title="Print summary as PDF"
              className="px-3.5 py-2 bg-white text-slate-700 text-xs font-semibold rounded-lg border border-slate-200 hover:border-blue-300 hover:text-blue-600 transition-all inline-flex items-center gap-1.5"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5zm-3 0h.008v.008H15V10.5z" />
              </svg>
              Print
            </button>
            <button
              onClick={handleCreate}
              className="px-4 py-2 bg-gradient-to-r from-blue-600 to-indigo-600 text-white text-sm font-semibold rounded-lg hover:shadow-lg transition-all hover:-translate-y-0.5 inline-flex items-center gap-1.5"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              New Use Case
            </button>
          </div>
        </div>

        {/* Stat strip */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6 print:hidden">
          <StatCard label="Use Cases" value={String(counts.total)} accent="from-blue-600 to-indigo-600" />
          <StatCard label="Avg Composite" value={counts.avg.toFixed(2)} accent="from-indigo-600 to-violet-600" />
          <StatCard label="GO" value={String(counts.go)} accent="from-emerald-500 to-teal-600" />
          <StatCard label="Conditional" value={String(counts.cond)} accent="from-amber-500 to-orange-500" />
          <StatCard label="NO GO" value={String(counts.no)} accent="from-red-500 to-pink-600" />
        </div>

        {/* Filters */}
        <div className="bg-white rounded-2xl border border-slate-200 p-4 mb-5 print:hidden">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-4">
              <input
                type="text"
                placeholder="Search by name, description, domain…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 focus:border-blue-400 focus:ring-2 focus:ring-blue-100 outline-none"
              />
            </div>
            <div className="md:col-span-2">
              <select className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200" value={filterAi} onChange={(e) => setFilterAi(e.target.value)}>
                <option value="all">All AI types</option>
                {AI_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div className="md:col-span-2">
              <select className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200" value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
                <option value="all">All statuses</option>
                {STATUSES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div className="md:col-span-2">
              <select className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200" value={filterVerdict} onChange={(e) => setFilterVerdict(e.target.value)}>
                <option value="all">All verdicts</option>
                <option value="GO">GO</option>
                <option value="CONDITIONAL GO">CONDITIONAL GO</option>
                <option value="NO GO">NO GO</option>
              </select>
            </div>
            <div className="md:col-span-2 flex items-center gap-2">
              <select className="flex-1 px-3 py-2 text-sm rounded-lg border border-slate-200" value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)}>
                <option value="composite">Sort: Composite</option>
                <option value="risk">Sort: Risk</option>
                <option value="readiness">Sort: Readiness</option>
                <option value="updated">Sort: Updated</option>
                <option value="name">Sort: Name</option>
              </select>
              <button
                onClick={() => setSortDesc((v) => !v)}
                title={sortDesc ? 'Descending' : 'Ascending'}
                className="px-2.5 py-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
              >
                {sortDesc ? '↓' : '↑'}
              </button>
            </div>
          </div>
        </div>

        {/* A `?record=` THAT RESOLVED TO NOTHING SAYS SO, rather than silently landing on an
            unfiltered table - which reads as "the link worked and this use case is one of
            these", with no way to tell which. Amber, not red: a stale link is not an error in
            the estate, and the rest of the page is perfectly usable. */}
        {!loading && recordNotFound && (
          <div className="flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3 mb-4">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
            <span>
              This link named use case <span className="font-mono">{recordNotFound}</span>, which
              is not in the list below &mdash; it has probably been deleted since the link was
              made. Nothing is preselected, so the table is showing everything rather than
              implying the record is one of these rows.
            </span>
          </div>
        )}

        {/* The two axes, and what was actually read to fill them. Rendered ABOVE the table
            rather than tucked into a tooltip: two similarly-named columns invite the
            assumption that one of them is wrong. */}
        {!loading && !error && filtered.length > 0 && (
          <GovernedAxisNote joinState={joinState} />
        )}

        {/* List / Empty / Loading */}
        {loading && <div className="text-sm text-slate-500 py-12 text-center">Loading use cases…</div>}
        {!loading && error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl p-4">{error}</div>
        )}
        {!loading && !error && filtered.length === 0 && (
          <EmptyState onCreate={handleCreate} hasItems={items.length > 0} />
        )}
        {!loading && !error && filtered.length > 0 && (
          <div className="bg-white rounded-2xl border border-slate-200 overflow-x-auto">
            <table className="w-full min-w-[1400px] text-sm">
              <thead className="bg-slate-50/60 border-b border-slate-200">
                <tr className="text-left text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                  <th className="px-5 py-3">Rank</th>
                  <th className="px-5 py-3">Use Case</th>
                  <th className="px-5 py-3">AI Type</th>
                  <th
                    className="px-5 py-3"
                    title={
                      'Status is the OWNER\'S OWN disposition, recorded on the Plan record '
                      + '(Concept / Active / Pilot / Production / Paused / Archived). It is '
                      + 'not the governed stage in the next column, and the two legitimately '
                      + 'disagree.'
                    }
                  >
                    Status
                  </th>
                  <th
                    className="px-5 py-3"
                    title={
                      'Where the GOVERNED lifecycle has actually taken this use case, read '
                      + 'from the lifecycle store. A different axis from Status: a use case '
                      + 'an owner calls Production may never have been registered here.'
                    }
                  >
                    Governed stage
                  </th>
                  <th
                    className="px-5 py-3"
                    title={
                      'Whether a business case is attributed to this use case, judged against '
                      + 'REQ-05 "Business justification documented", which gates Submitted '
                      + 'to Risk Assessed. Hover any verdict for the reason behind it.'
                    }
                  >
                    Business case
                  </th>
                  <th className="px-5 py-3 text-right">Composite</th>
                  <th className="px-5 py-3 text-right">Risk</th>
                  <th className="px-5 py-3 text-right">Readiness</th>
                  <th className="px-5 py-3">Verdict</th>
                  <th className="px-5 py-3 text-right print:hidden">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((u, i) => {
                  const joinCell = joinCellFor(joinState, joinByUseCase, u.use_case_id);
                  return (
                  <tr key={u.use_case_id} className="hover:bg-slate-50/40 transition-colors">
                    <td className="px-5 py-3">
                      <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-slate-100 text-slate-600 text-xs font-bold">{i + 1}</span>
                    </td>
                    <td className="px-5 py-3">
                      <div className="font-semibold text-slate-800">{u.name}</div>
                      <div className="text-xs text-slate-500 truncate max-w-md">
                        {u.business_domain ? <span className="text-slate-600 font-medium">{u.business_domain}</span> : null}
                        {u.business_domain && u.description ? ' · ' : ''}
                        {u.description}
                      </div>
                    </td>
                    <td className="px-5 py-3 whitespace-nowrap"><AiTypeBadge type={u.ai_type} /></td>
                    {/* Plan's OWN field. It STAYS, and is deliberately not merged with the
                        governed stage beside it - see `GovernedAxisNote`. */}
                    <td className="px-5 py-3 text-slate-600 whitespace-nowrap">{u.status}</td>
                    <td className="px-5 py-3 whitespace-nowrap"><GovernedStageCell cell={joinCell} /></td>
                    <td className="px-5 py-3 whitespace-nowrap"><BusinessCaseCell cell={joinCell} /></td>
                    <td className="px-5 py-3 text-right">
                      {/* '—' when the record carries no computed block, matching the Risk and
                          Verdict columns. `?? 0` published a confident 0.00 composite for a use
                          case nothing had scored. A scored 0 still prints as 0.00. */}
                      <div className="font-bold tabular-nums text-slate-800">{u.computed ? u.computed.composite.toFixed(2) : '—'}</div>
                      <div className="h-1 w-20 ml-auto bg-slate-100 rounded-full overflow-hidden mt-1">
                        <div
                          className="h-full bg-gradient-to-r from-blue-500 to-indigo-500"
                          style={{ width: `${Math.min(100, ((u.computed?.composite ?? 0) / 5) * 100)}%` }}
                        />
                      </div>
                    </td>
                    <td className="px-5 py-3 text-right tabular-nums text-slate-700">
                      <Link
                        to="/govern/risk"
                        className="inline-flex items-center gap-1 hover:text-blue-600 transition-colors"
                        title="View risk governance details"
                      >
                        {u.computed?.risk_score ?? '—'}
                        <Icon name="shield-check" className="w-3.5 h-3.5 text-slate-400 hover:text-blue-500" />
                      </Link>
                    </td>
                    <td className="px-5 py-3 text-right tabular-nums text-slate-700">{u.computed ? u.computed.readiness_score.toFixed(2) : '—'}</td>
                    <td className="px-5 py-3 whitespace-nowrap">
                      <span className={`inline-block text-[10px] font-bold px-2 py-1 rounded-full border whitespace-nowrap ${verdictColor(u.computed?.go_no_go ?? 'CONDITIONAL GO')}`}>
                        {u.computed?.go_no_go ?? '—'}
                      </span>
                    </td>
                    <td className="px-5 py-3 print:hidden">
                      <div className="flex items-center justify-end gap-1">
                        <ExportReportButton getDefinition={() => buildUseCaseReport(u)} variant="link" label="Export" title="Download this use case as a PDF report" />
                        <button onClick={() => handleEdit(u)} className="text-xs font-semibold text-blue-600 hover:text-blue-800 px-2 py-1 rounded-md hover:bg-blue-50">Edit</button>
                        <button onClick={() => handleDeleteClick(u)} className="text-xs font-semibold text-red-600 hover:text-red-800 px-2 py-1 rounded-md hover:bg-red-50">Delete</button>
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <UseCaseDrawer
        open={drawerOpen}
        initial={editing}
        /* `?record=` is cleared on close, or a reload reopens the drawer the user just shut. */
        onClose={() => { setDrawerOpen(false); clearRecordParam(); }}
        onSubmit={handleSubmit}
      />

      <ValueCostReport
        open={reportOpen}
        items={filtered}
        onClose={() => setReportOpen(false)}
      />

      <ConfirmDialog
        open={!!confirmDelete}
        title="Delete Use Case"
        message={`Are you sure you want to delete "${confirmDelete?.name}"? This action cannot be undone.`}
        confirmText="Delete"
        cancelText="Cancel"
        variant="danger"
        onConfirm={handleDeleteConfirm}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}

/* ─────────────────────────── the two joined columns, rendered ───────────────────────────── */

/** The chip every "could not be read" state uses, so an outage can never look like an absence. */
function NotReadChip({ why, label = 'Not read' }: { why: string; label?: string }) {
  return (
    <span
      title={why}
      className="inline-flex items-center gap-1 w-fit text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-full border border-dashed border-amber-300 bg-amber-50/60 text-amber-700"
    >
      <Icon name="eye-slash" className="w-3 h-3" />
      {label}
    </span>
  );
}

const BAND_LABEL: Record<'pre-governance' | 'governance' | 'terminal', string> = {
  'pre-governance': 'Pre-governance',
  'governance': 'Governance',
  'terminal': 'Terminal',
};

/**
 * Where governance has taken this use case: the stage, or one of the TWO different reasons
 * there is no stage.
 *
 * `not-registered` and `unreadable` both arrive with `governed_stage: null` and only
 * `stage_state` tells them apart. The first is an absence somebody closes by registering the
 * use case; the second is an outage nobody closes by doing governance work. They are drawn
 * differently on purpose.
 */
function GovernedStageCell({ cell }: { cell: JoinCell }) {
  if (cell.kind === 'reading') {
    return (
      <span className="text-[10px] uppercase tracking-wider text-slate-400" title="The governed-stage read is still in flight.">
        Reading…
      </span>
    );
  }
  if (cell.kind === 'not-read') return <NotReadChip why={cell.why} />;

  const row = cell.row;
  if (row.stage_state === 'unreadable') {
    return (
      <NotReadChip
        why={
          'The lifecycle store could not be READ for this use case, so its governed stage is '
          + 'unknown. This is NOT "not in governance" - nobody can currently see where this '
          + 'use case is on the governed axis.'
        }
      />
    );
  }
  if (row.stage_state === 'not-registered') {
    return (
      <span
        title={
          'The lifecycle store answered and holds no record for this use case: it exists in '
          + 'Plan and has never been registered on the governed lifecycle axis. It has not '
          + 'failed a gate, it has not reached one. Anything created before the entry-stage '
          + 'path landed reads this way.'
        }
        className="inline-flex items-center gap-1 w-fit text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-full border border-dashed border-slate-300 bg-white text-slate-500"
      >
        <Icon name="minus-circle" className="w-3 h-3" />
        Not in governance
      </span>
    );
  }
  // `registered`. The stage is published for every registered row; the guard below is for a
  // contract violation, and it reports one rather than inventing a stage or drawing a blank.
  if (!row.governed_stage) {
    return (
      <NotReadChip
        why={
          'The join reports this use case as registered but published no stage for it, so the '
          + 'stage cannot be stated. Treat it as unread rather than absent.'
        }
        label="Stage not published"
      />
    );
  }
  const band = row.governed_band;
  return (
    <div className="flex flex-col gap-0.5">
      <span className={`text-xs font-semibold ${band === 'terminal' ? 'text-slate-500' : 'text-slate-800'}`}>
        {row.governed_stage}
      </span>
      <span className="text-[10px] text-slate-500">
        {band ? BAND_LABEL[band] : 'Band not published'}
        {row.governed_position !== null
          ? ` · step ${row.governed_position}`
          : band === 'terminal' ? ' · an outcome, not a step' : ''}
      </span>
    </div>
  );
}

/**
 * The REQ-05 verdict, plus the attachment fact, which are TWO facts and stay separable.
 *
 * A pre-governance, unregistered or terminal stage decides the verdict BY ITSELF even when
 * the business-case store is unreadable - "no business case is needed at Ideation" is true
 * whether or not the attachment could be read - so the verdict is not downgraded in that
 * case. The second line is what keeps the response honest: it says the ATTACHMENT was not
 * read, beside a verdict that did not need it.
 */
function BusinessCaseCell({ cell }: { cell: JoinCell }) {
  if (cell.kind === 'reading') {
    return (
      <span className="text-[10px] uppercase tracking-wider text-slate-400" title="The business-case read is still in flight.">
        Reading…
      </span>
    );
  }
  if (cell.kind === 'not-read') return <NotReadChip why={cell.why} />;

  const row = cell.row;
  const meta = REQUIREMENT_META[row.business_case_requirement];
  return (
    <div className="flex flex-col gap-0.5">
      {/* `requirement_note` is mandatory on the wire and is rendered here rather than
          dropped: a bare "missing past the gate" chip is an accusation a reader cannot
          check. */}
      <span
        title={row.requirement_note}
        className={`inline-flex items-center gap-1 w-fit text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-full border ${meta.className}`}
      >
        <Icon name={meta.icon} className="w-3 h-3" />
        {meta.label}
      </span>
      {row.business_case === 'unreadable' && (
        <span
          className="text-[10px] text-amber-700"
          title={
            'The business-case store could not be read, so whether one is attributed to this '
            + 'use case is unknown. The verdict above was decided by the stage alone.'
          }
        >
          attachment not read
        </span>
      )}
      {row.business_case === 'attached' && row.business_case_ids.length > 0 && (
        <span
          className="text-[10px] text-slate-500"
          title={`Attributed by scope_use_case_id: ${row.business_case_ids.join(', ')}`}
        >
          {row.business_case_ids.length} attributed
        </span>
      )}
    </div>
  );
}

/** `rows_read` is NULL on a failed read and never 0 - a 0 would claim a measured empty store. */
function rowsReadLabel(rows: number | null): string {
  return rows === null ? 'not read' : `${rows} row(s)`;
}

/**
 * Why there are two status-shaped columns, what REQ-05 is, and what was actually read.
 *
 * The explanation is RENDERED rather than left in a tooltip because two similar-looking
 * columns invite the assumption that one of them is a bug.
 */
function GovernedAxisNote({ joinState }: { joinState: JoinState }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 mb-4 print:hidden">
      <div className="flex items-start gap-2">
        <Icon name="information-circle" className="w-4 h-4 text-blue-500 mt-0.5 shrink-0" />
        <div className="text-xs text-slate-600 space-y-1.5">
          <div>
            <span className="font-semibold text-slate-800">
              Status and Governed stage are two different axes and they legitimately disagree.
            </span>{' '}
            Status is the owner&rsquo;s own disposition on the Plan record; Governed stage is
            where the governed lifecycle has actually taken the use case. A use case an owner
            calls Production may never have been registered in governance, so neither column
            is wrong when they differ &mdash; the disagreement is the finding.
          </div>
          <div>
            <span className="font-semibold text-slate-800">Business case</span> is judged
            against REQ-05 &ldquo;Business justification documented&rdquo;, which gates
            Submitted &rarr; Risk Assessed. So none is owed at the three pre-governance stages
            (Ideation, Prototype, Prove Value), one is needed to leave Submitted, and an absent
            one <span className="font-semibold text-rose-700">past that gate</span> is a real
            finding rather than an expected absence.
          </div>
        </div>
      </div>
      <JoinReadSummary joinState={joinState} />
    </div>
  );
}

/** What the join actually read, per store, and the counts that qualify the two columns. */
function JoinReadSummary({ joinState }: { joinState: JoinState }) {
  if (joinState.kind === 'reading') {
    return (
      <div className="mt-3 pt-3 border-t border-slate-200/60 text-[11px] text-slate-400">
        Reading the governed stage and business-case attribution&hellip;
      </div>
    );
  }
  if (joinState.kind === 'failed') {
    return (
      <div className="mt-3 pt-3 border-t border-slate-200/60 flex items-start gap-2 text-[11px] text-amber-800">
        <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
        <span>{joinState.reason}</span>
      </div>
    );
  }

  const r = joinState.response;
  const missing = r.by_requirement['missing-past-gate'];
  const unreadableStages = r.by_stage_state['unreadable'];
  return (
    <div className="mt-3 pt-3 border-t border-slate-200/60 space-y-1.5 text-[11px] text-slate-500">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>
          Lifecycle store: <span className="font-semibold text-slate-700">{r.lifecycle.source}</span>
          {' · '}{rowsReadLabel(r.lifecycle.rows_read)}
        </span>
        <span>
          Business cases: <span className="font-semibold text-slate-700">{r.business_cases.source}</span>
          {' · '}{rowsReadLabel(r.business_cases.rows_read)}
          {r.business_cases.attributed_rows !== null && (
            <span>, {r.business_cases.attributed_rows} carrying a use-case anchor</span>
          )}
        </span>
        <span>
          Registered: <span className="font-semibold text-slate-700">{r.by_stage_state['registered']}</span>
          {' · '}not in governance:{' '}
          <span className="font-semibold text-slate-700">{r.by_stage_state['not-registered']}</span>
          {unreadableStages > 0 && (
            <span className="text-amber-700">{' · '}stage not read: {unreadableStages}</span>
          )}
        </span>
      </div>
      {/* THE MISSING COUNT NEVER APPEARS WITHOUT THE ATTRIBUTION FLOOR BESIDE IT. With no
          business case carrying a `scope_use_case_id`, every "missing" is a WIRING gap, and
          a bare count would accuse people of work they may well have done. */}
      {missing > 0 && (
        <div className="flex items-start gap-2 text-rose-800 bg-rose-50 border border-rose-200 rounded-lg p-2">
          <Icon name="shield-exclamation" className="w-3.5 h-3.5 text-rose-600 mt-0.5 shrink-0" />
          <span>
            <span className="font-bold">{missing}</span> use case(s) are past the REQ-05 gate
            with no business case attributed.{' '}
            {r.business_cases.note ?? ''}
          </span>
        </div>
      )}
      {!r.live && r.note && (
        <div className="flex items-start gap-2 text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
          <span>{r.note}</span>
        </div>
      )}
    </div>
  );
}

function StatCard({ label, value, accent }: { label: string; value: string; accent: string }) {
  return (
    <div className="bg-white rounded-2xl border border-slate-200 p-4">
      <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">{label}</div>
      <div className={`text-2xl font-bold bg-gradient-to-r ${accent} bg-clip-text text-transparent mt-1 tabular-nums`}>{value}</div>
    </div>
  );
}

function AiTypeBadge({ type }: { type: string }) {
  const map: Record<string, string> = {
    'Traditional ML': 'bg-blue-50 text-blue-700 border-blue-200',
    'Generative AI': 'bg-violet-50 text-violet-700 border-violet-200',
    'Agentic AI': 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200',
  };
  return <span className={`inline-block text-[10px] font-bold px-2 py-1 rounded-full border whitespace-nowrap ${map[type] || 'bg-slate-50 text-slate-600 border-slate-200'} uppercase tracking-wider`}>{type}</span>;
}

function EmptyState({ onCreate, hasItems }: { onCreate: () => void; hasItems: boolean }) {
  return (
    <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-10 text-center">
      <div className="w-12 h-12 mx-auto rounded-2xl bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center mb-3 shadow-md">
        <svg className="w-6 h-6 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z" />
        </svg>
      </div>
      <h3 className="text-base font-semibold text-slate-800 mb-1">
        {hasItems ? 'No matches' : 'No use cases yet'}
      </h3>
      <p className="text-sm text-slate-500 max-w-md mx-auto mb-4">
        {hasItems
          ? 'Try clearing filters, or add a new candidate to score.'
          : 'Add your first candidate to start scoring it against the 25 weighted sub-criteria.'}
      </p>
      <button onClick={onCreate} className="px-4 py-2 bg-gradient-to-r from-blue-600 to-indigo-600 text-white text-sm font-semibold rounded-lg hover:shadow-lg">
        + New Use Case
      </button>
    </div>
  );
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
