import { Link } from 'react-router-dom';
import { Fragment, useEffect, useMemo, useState } from 'react';

import { Icon } from '../govern/icons';
import { AgentContextPanel } from './AgentContextPanel';
import {
  curatedReadOutcome,
  denominators,
  filterAgents,
  listEmptyState,
  listReadOutcome,
} from './agentContextDerive';
import { agentsApi, type CuratedAgent, type RegisteredAgent } from './api';
import { useCallerRole } from '../govern/useCallerRole';
import { roleGate } from '../govern/rbacGate';

// Registry → Agents landing. Mirrors MCP Servers / A2A Agents UX:
//   * "My Agents" tab — records the user has published
//   * "Browse Curated" tab — hand-curated list (AWS frontier agents,
//     FSI samples) with a Deploy button that publishes to the registry
// Distinct from A2A Agents because those are A2A-protocol peers with
// AgentCards; these are runtime-bound / MCP-callable / auto-registered
// peers.

type Tab = 'my' | 'curated';

const POSTURE_TONE: Record<string, string> = {
  official:     'text-emerald-700 bg-emerald-50',
  community:    'text-slate-700 bg-slate-100',
  experimental: 'text-amber-700 bg-amber-50',
};

const STATUS_TONE: Record<string, string> = {
  active:     'text-emerald-700 bg-emerald-50',
  pending:    'text-amber-700 bg-amber-50',
  rejected:   'text-red-700 bg-red-50',
  deprecated: 'text-slate-500 bg-slate-100 line-through',
  failed:     'text-red-700 bg-red-50',
  unknown:    'text-slate-500 bg-slate-100',
};

export default function AgentsLanding() {
  const [tab, setTab] = useState<Tab>('my');
  const [mine, setMine] = useState<RegisteredAgent[]>([]);
  const [curated, setCurated] = useState<CuratedAgent[]>([]);
  const [loading, setLoading] = useState(true);
  // `err` is the WRITE-PATH banner: deploy and delete failures only. It is deliberately NOT
  // the read-path signal any more. Passing it as `listEmptyState`'s `warning` is what made
  // the `registry-unread` arm unreachable - nothing on the read path ever set it.
  const [err, setErr] = useState('');
  // The read path's own two facts, from `listReadOutcome`. Separate state because they must
  // survive independently: a failed LIST and a failed CURATED read are different sentences
  // about different things, and neither is a write error.
  const [listWarning, setListWarning] = useState<string | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [curatedWarning, setCuratedWarning] = useState<string | null>(null);
  // `roleLevel` is null when the identity read failed or has not settled. `roleGate`
  // treats that as UNKNOWN rather than as read-only, so the control is disabled with a
  // different sentence — "we could not read your role" is not "you may not do this", and
  // collapsing the two is how a transient identity failure gets reported as a permission
  // decision.
  const { roleLevel } = useCallerRole();
  const deleteGate = roleGate(roleLevel, 'OPERATOR', 'Deprecating a registry record');
  // OPERATOR because `POST /api/v1/agents` requires it as of 2026-11-15. It was VIEWER —
  // which authenticates the caller and then distinguishes none of the three roles — so this
  // page used to TELL the user the server would let a read-only account through, and it was
  // right. Both of this page's writes now draw the same line, which is the coherent pair:
  // creating a governed record may not be cheaper than deprecating one.
  const registerGate = roleGate(roleLevel, 'OPERATOR', 'Registering an Agent in the registry');

  const [adding, setAdding] = useState<string>('');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // One row open at a time. The context read is ~40 AWS calls, so opening several at once
  // would multiply that for no operator benefit.
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Filtered view + the only denominator this endpoint publishes.
  //
  // `denominators` is fed `loaded: mine.length` under its own name now. It used to be fed
  // as `agent_records`, i.e. as the registry's record count, which made `shortOfRecords`
  // ("short for a reason other than the filter") arithmetically identical to "the filter is
  // hiding rows". Measured 2026-10-29, `/agents/list` publishes no record count at all, so
  // the contract moved to what the page can actually measure: `shown` / `loaded` /
  // `hiddenByFilter`.
  const shown = useMemo(() => filterAgents(mine, query), [mine, query]);
  const counts = useMemo(
    () => denominators({ shown: shown.length, loaded: mine.length }),
    [shown.length, mine.length],
  );
  // An UNREAD registry and an EMPTY one are different facts: `[]` from a failed read is the
  // absence of a measurement, not a measurement of absence. Both of this call's honesty
  // inputs come from `listReadOutcome` - `listWarning` carries the backend's own
  // `warning` or the rejection message, and `listFailed` is set whenever no row count was
  // measured. Before, `warning` was the write-path banner and `loadFailed` was not passed
  // at all, so a failed list rendered "No agents registered yet." over a Browse-curated
  // button.
  const emptyState = useMemo(
    () =>
      listEmptyState({
        warning: listWarning,
        loadFailed: listFailed,
        total: mine.length,
        filtered: shown.length,
        query,
      }),
    [listWarning, listFailed, mine.length, shown.length, query],
  );

  // A curated card is considered "already added to registry" if ANY of
  // the following matches an entry in `mine`:
  //   * curated_id equal (set by Deploy-to-Registry on the record's data blob)
  //   * runtime_ref equal (normalized: trimmed + lowercased)
  //   * displayName equal (case-insensitive) — fallback for legacy records
  //     that pre-date the curated_id field or were hand-registered with
  //     the same title.
  // Deprecated records still count as "added" — the point is to hide the
  // curated tile so the user can't re-add a duplicate. If they want to
  // re-deploy, they should un-deprecate in Registry → Agents first.
  const isCuratedAdded = (c: CuratedAgent, minelist: RegisteredAgent[]) => {
    const cid = c.id?.trim();
    const cref = (c.runtime_ref || '').trim().toLowerCase();
    const cname = (c.name || '').trim().toLowerCase();
    return minelist.some((a) => {
      if (cid && a.curated_id && a.curated_id.trim() === cid) return true;
      if (cref && (a.runtime_ref || '').trim().toLowerCase() === cref) return true;
      if (cname && (a.name || '').trim().toLowerCase() === cname) return true;
      return false;
    });
  };

  const curatedAvailableCount = useMemo(
    () => curated.filter((c) => !isCuratedAdded(c, mine)).length,
    [curated, mine],
  );

  // THE READ PATH. Every branch of both settlements is recorded; nothing is dropped.
  //
  // The previous body was `if (m.status === 'fulfilled') setMine(m.value.agents || [])` with
  // no else and no reader for `m.value.warning`, so a rejected list and an unconfigured
  // backend both left `mine` at `[]` with no record that anything had gone wrong. The page
  // then rendered "No agents registered yet." plus a "Browse curated agents" button - a
  // factual claim about the customer's AWS account, made from a read that never answered.
  //
  // `listReadOutcome` / `curatedReadOutcome` hold that classification so a test can call it.
  // `.catch` is here because `Promise.allSettled` never rejects but a THROW INSIDE this
  // `.then` would, and `.finally` does not handle it - the page would clear its skeleton and
  // sit on stale state with an unhandled rejection in the console.
  const load = () => {
    setLoading(true);
    Promise.allSettled([agentsApi.list(), agentsApi.curated()])
      .then(([m, c]) => {
        const list = listReadOutcome(m);
        setMine(list.agents);
        setListWarning(list.warning);
        setListFailed(list.loadFailed);

        const cur = curatedReadOutcome(c);
        setCurated(cur.agents);
        setCuratedWarning(cur.warning);
      })
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        setMine([]);
        setListWarning(`The registry list could not be processed: ${message}`);
        setListFailed(true);
      })
      .finally(() => setLoading(false));
  };
  useEffect(load, []);

  // THE SERVER DRAWS NO ROLE LINE ON THIS WRITE, AND THE UI MUST NOT INVENT ONE.
  //
  // `POST /api/v1/agents` is `require_role(Role.VIEWER)` (`api/routes/agents.py:239`),
  // which authenticates the caller and then draws no role distinction at all -- `Role` is
  // an IntEnum with `VIEWER = 0` and the check is `user_role < min_role`, so it can never
  // fire. Its sibling `DELETE /agents/{id}` requires OPERATOR (`:300`), so creating a
  // governed registry record is cheaper than deprecating one.
  //
  // Gating this button at OPERATOR would REFUSE USERS THE SERVER PERMITS, which is the
  // mirror defect of an ungated write and just as dishonest: the UI would be asserting a
  // policy nobody chose. Choosing the real level needs a decision about the intended
  // onboarding flow -- and that decision is not free-standing, because the compensating
  // control cannot currently cover this resource either: `approval_policy_engine.py:189`
  // returns MODE_AUTO_APPROVE when no policy matches, and `approval_policies.py:61`
  // `RESOURCE_KINDS` has no "agent" member, so an agent-targeting policy cannot be
  // authored. Raised to the humans rather than guessed.
  //
  // What the UI CAN fix without inventing policy is the FRICTION ASYMMETRY. Delete has a
  // confirmation; this had none, so one click created an AWS Agent Registry record and
  // submitted it for approval. A confirmation is parity with its own sibling, not a new
  // rule.
  const deployCurated = async (c: CuratedAgent) => {
    // Guarded here as well as on the button. The button is the only caller today, but a
    // disabled attribute is an affordance and not an enforcement, and this handler is what
    // actually issues the write.
    if (!registerGate.allowed) return;
    if (!window.confirm(
      `Register "${c.name}" in the Agent Registry?\n\n`
      + 'This writes a real AWS Agent Registry record and submits it for approval where an '
      + 'approval policy matches. It is a write, not a preview.\n\n'
      + 'Where NO active approval policy matches, the record is created already APPROVED '
      + 'and no approval row is queued — so treat this as the decision, not a request for '
      + 'one.'
    )) return;
    setAdding(c.id);
    setErr('');
    try {
      await agentsApi.register({
        name: c.name,
        runtime: c.runtime,
        runtime_ref: c.runtime_ref,
        description: c.description,
        capabilities: c.capabilities || [],
        auth_hint: c.auth_hint || 'none',
        category: c.category,
        source: 'curated',
        curated_id: c.id,
      });
      load();
      setTab('my');
    } catch (e) {
      setErr(String(e));
    } finally {
      setAdding('');
    }
  };

  const deleteAgent = async (a: RegisteredAgent) => {
    if (!window.confirm(`Deprecate Agent "${a.name}"?\n\nThe record is soft-deleted (kept in the registry as DEPRECATED for audit); it stops appearing in discovery results.`))
      return;
    setErr('');
    setDeletingId(a.agent_id);
    try {
      await agentsApi.remove(a.agent_id);
      setMine((prev) => prev.filter((r) => r.agent_id !== a.agent_id));
      load();
    } catch (e) {
      setErr(String(e));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="relative z-10 max-w-7xl mx-auto px-6 py-8">
      {/* Breadcrumb */}
      <div className="mb-2 flex items-center gap-2 text-xs text-slate-500">
        <Link to="/registry" className="hover:text-slate-700">Registry</Link>
        <span>›</span>
        <span className="text-slate-700 font-medium">Agents</span>
      </div>

      {/* Hero */}
      <div className="rounded-2xl p-8 mb-6 text-white shadow-lg bg-gradient-to-br from-indigo-500 to-blue-600">
        <div className="flex items-start justify-between gap-6 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 mb-3">
              <span className="text-[10px] font-bold uppercase tracking-widest bg-white/15 px-2 py-0.5 rounded-full">
                Build · Registry · Agents
              </span>
              <span className="text-[10px] font-bold uppercase tracking-widest bg-white/15 px-2 py-0.5 rounded-full">
                AWS Agent Registry · AGENT
              </span>
            </div>
            <h1 className="text-3xl font-semibold tracking-tight mb-2">Agents</h1>
            <p className="text-white/85 text-sm max-w-2xl leading-relaxed">
              Autonomous peer agents catalogued in the AVA registry — runtime-bound (AgentCore Runtime, Bedrock
              Agents, custom) rather than A2A-protocol peers. Publish once; discoverable across teams once
              approved through the Approval Queue.
            </p>
          </div>
        </div>
      </div>

      {err && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 mb-3">{err}</div>}

      {/* READ-PATH BANNERS, separate from the write-path one above and from the empty state
          below. The empty state only renders when `shown.length === 0`; a list read that
          failed on RELOAD (after a deploy or a delete) can leave rows on screen, and those
          rows would then be stale data under no notice at all. So the warning is rendered
          whenever it exists, independently of the row count. */}
      {listWarning && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 mb-3">
          <div className="flex items-center gap-1.5">
            <Icon name="exclamation-triangle" className="h-4 w-4 text-amber-600 shrink-0" />
            <span className="text-xs font-semibold text-amber-900">Registry list not measured</span>
          </div>
          <p className="mt-1 text-[11px] text-amber-800">
            {listWarning} Nothing below is a statement about what this account has
            registered — the list was not read.
          </p>
        </div>
      )}
      {curatedWarning && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 mb-3">
          <div className="flex items-center gap-1.5">
            <Icon name="exclamation-triangle" className="h-4 w-4 text-amber-600 shrink-0" />
            <span className="text-xs font-semibold text-amber-900">Curated list not read</span>
          </div>
          <p className="mt-1 text-[11px] text-amber-800">
            {curatedWarning} The Browse Curated count is not a count of available reference
            agents.
          </p>
        </div>
      )}

      {/* Tabs */}
      <div className="flex items-center gap-1 mb-4 border-b border-slate-200">
        {(['my', 'curated'] as Tab[]).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-3 py-1.5 text-xs font-medium border-b-2 -mb-px transition-colors ${
              tab === t ? 'text-indigo-700 border-indigo-500' : 'text-slate-500 border-transparent hover:text-slate-800'
            }`}
          >
            {t === 'my' ? `My Agents (${mine.length})` : `Browse Curated (${curatedAvailableCount})`}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-slate-400 py-8 text-center">Loading…</div>}

      {!loading && tab === 'my' && (
        <>
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Icon name="magnifying-glass" className="absolute left-2.5 top-2 h-4 w-4 text-slate-400" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search name, runtime, capability…"
                aria-label="Search registered agents"
                className="w-full rounded-lg border border-slate-200 bg-white/80 py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none"
              />
            </div>
            {/* HONEST DENOMINATOR, and only the one this endpoint publishes. "3 agents"
                while a filter is active is a lie of omission, so the loaded count appears
                whenever the filter is hiding rows. It is NOT labelled "of N records":
                /agents/list sends no record count, and the registry holds at least one
                GATEWAY record this page correctly never shows. */}
            <p className="text-[11px] text-slate-500 shrink-0">
              {counts.hiddenByFilter
                ? `${counts.shown} of ${counts.loaded} loaded shown`
                : `${counts.shown} agent${counts.shown === 1 ? '' : 's'}`}
            </p>
          </div>
          {shown.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white/60 px-8 py-16 text-center">
              {/* THREE DISTINCT EMPTY STATES, not one. "No agents registered" while a
                  search is filtering them out is simply false, and an operator who cannot
                  tell the difference will conclude the registry is empty. */}
              <div className="text-slate-500 text-sm mb-4">
                {emptyState === 'registry-unread'
                  ? 'The registry could not be read, so the agent list is unknown — not empty.'
                  : emptyState === 'filtered-to-zero'
                    ? `No agent matches “${query}”. ${mine.length} registered.`
                    : 'No agents registered yet.'}
              </div>
              {emptyState === 'registry-empty' ? (
                <button onClick={() => setTab('curated')} className="text-xs bg-indigo-600 text-white hover:bg-indigo-700 px-3 py-1.5 rounded-lg font-medium">
                  Browse curated agents
                </button>
              ) : emptyState === 'filtered-to-zero' ? (
                <button onClick={() => setQuery('')} className="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1.5 rounded-lg font-medium">
                  Clear search
                </button>
              ) : null}
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-200 bg-white/80 shadow-sm overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr>
                    <th className="text-left text-[10px] font-bold uppercase tracking-widest text-slate-500 px-4 py-2">Name</th>
                    <th className="text-left text-[10px] font-bold uppercase tracking-widest text-slate-500 px-4 py-2">Runtime</th>
                    <th className="text-left text-[10px] font-bold uppercase tracking-widest text-slate-500 px-4 py-2">Capabilities</th>
                    <th className="text-left text-[10px] font-bold uppercase tracking-widest text-slate-500 px-4 py-2 w-24">Status</th>
                    <th className="text-left text-[10px] font-bold uppercase tracking-widest text-slate-500 px-4 py-2 w-24">Source</th>
                    <th className="text-left text-[10px] font-bold uppercase tracking-widest text-slate-500 px-4 py-2 w-28">Updated</th>
                    <th className="text-right text-[10px] font-bold uppercase tracking-widest text-slate-500 px-4 py-2 w-24">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((a) => (
                    // KEYED FRAGMENT, and the key belongs HERE rather than on the <tr>.
                    //
                    // This was a bare `<>`, which React logs a key warning for - and the
                    // warning is the small half. An unkeyed fragment is reconciled
                    // POSITIONALLY: React matches child N of the old array to child N of the
                    // new one. The search box mutates this array on every keystroke
                    // (`filterAgents`), so a row that moves from index 4 to index 1 is
                    // reconciled against whatever used to be at index 1. The `<tr>`'s own
                    // key could not fix that, because it only orders siblings INSIDE the
                    // fragment; the fragments themselves were the unkeyed list.
                    //
                    // The consequence is specific to this table. The second child is the
                    // expanded `<AgentContextPanel recordId={a.agent_id} />`, which holds
                    // nine governance sections in its own state. Reconciled positionally it
                    // keeps that state and re-fetches on the `recordId` effect, so for one
                    // paint another agent's kill-switch state, execution role and blast
                    // radius render inside this agent's row - under Live badges, because
                    // they were live for the agent they were read for. The refetch corrects
                    // it; a screenshot or a glance taken first does not.
                    <Fragment key={a.agent_id}>
                    <tr
                      onClick={() => setExpandedId(expandedId === a.agent_id ? null : a.agent_id)}
                      className="border-b border-slate-100 last:border-0 hover:bg-indigo-50/40 transition-colors cursor-pointer"
                      aria-expanded={expandedId === a.agent_id}
                    >
                      <td className="px-4 py-2.5 font-medium">
                        <div className="flex items-center gap-1.5">
                          <Icon
                            name={expandedId === a.agent_id ? 'chevron-down' : 'chevron-right'}
                            className="h-3.5 w-3.5 text-slate-400 shrink-0"
                          />
                          <span className="text-slate-800 truncate">{a.name}</span>
                        </div>
                        {a.description && <div className="text-[11px] text-slate-500 truncate max-w-md">{a.description}</div>}
                      </td>
                      <td className="px-4 py-2.5 text-xs font-mono text-slate-600 truncate max-w-xs">
                        <div>{a.runtime}</div>
                        <div className="text-[10px] text-slate-400 truncate max-w-xs">{a.runtime_ref}</div>
                      </td>
                      <td className="px-4 py-2.5">
                        {a.capabilities?.length ? (
                          <div className="flex flex-wrap gap-1">
                            {a.capabilities.slice(0, 3).map((c) => (
                              <span key={c} className="text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded">{c}</span>
                            ))}
                            {a.capabilities.length > 3 && (
                              <span className="text-[10px] text-slate-400">+{a.capabilities.length - 3}</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full uppercase tracking-wider ${STATUS_TONE[a.status] || STATUS_TONE.unknown}`}>
                          {a.status}
                        </span>
                      </td>
                      <td className="px-4 py-2.5">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full uppercase tracking-wider ${a.source === 'curated' ? 'text-violet-700 bg-violet-50' : 'text-slate-700 bg-slate-100'}`}>
                          {a.source}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-500">{(a.updated_at || '').replace('T', ' ').slice(0, 19) || '—'}</td>
                      <td className="px-4 py-2.5 text-right">
                        {/* ROLE-GATED AT THE LEVEL THE SERVER ITSELF DECLARES, read off
                            `DELETE /api/v1/agents/{agent_id}`'s own decorator
                            (`api/routes/agents.py:300`, `require_role(Role.OPERATOR)`) --
                            not a level chosen here. Before 2026-11-12 this surface had no
                            role awareness at all: `components/agents/**` contained no
                            `roleGate`, `useCallerRole` or `RoleNotice`, so a read-only
                            user clicked Delete and learned their permissions from a 403.
                            The reason is rendered, because a disabled control with no
                            explanation is indistinguishable from a broken one. */}
                        <button
                          onClick={(e) => {
                            // The row is now a disclosure control. Without stopPropagation a
                            // click on Delete would ALSO toggle the row - and worse, a
                            // mis-aimed click near Delete becomes a destructive action with
                            // an expand as cover.
                            e.stopPropagation();
                            deleteAgent(a);
                          }}
                          disabled={deletingId === a.agent_id || !deleteGate.allowed}
                          className="text-xs text-red-600 hover:underline disabled:text-slate-300 disabled:no-underline disabled:cursor-not-allowed"
                          title={deleteGate.reason ?? 'Deprecate this Agent (soft-delete; kept in registry as DEPRECATED)'}
                        >
                          {deletingId === a.agent_id ? 'Deleting…' : 'Delete'}
                        </button>
                      </td>
                    </tr>
                    {expandedId === a.agent_id && (
                      <tr>
                        <td colSpan={7} className="p-0">
                          <AgentContextPanel recordId={a.agent_id} />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {!loading && tab === 'curated' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {curated
            .filter((c) => !isCuratedAdded(c, mine))
            .map((c) => (
              <div key={c.id} className="rounded-2xl border border-slate-200 bg-white/85 shadow-sm p-5 hover:shadow-md transition-shadow">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-base font-semibold text-slate-900 truncate">{c.name}</h2>
                      <span className={`text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded-full ${POSTURE_TONE[c.posture] || 'text-slate-700 bg-slate-100'}`}>
                        {c.posture}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500">{c.publisher} · {c.category}</div>
                  </div>
                </div>

                <p className="text-xs text-slate-600 leading-relaxed mb-3">{c.description}</p>

                <div className="text-[11px] text-slate-500 mb-2">
                  <span className="font-semibold text-slate-600">Runtime:</span>{' '}
                  <code className="font-mono bg-slate-100 px-1 rounded">{c.runtime}</code>
                </div>

                {c.capabilities && c.capabilities.length > 0 && (
                  <div className="flex flex-wrap gap-1 mb-3">
                    {c.capabilities.map((cap) => (
                      <span key={cap} className="text-[9px] px-1.5 py-0.5 bg-indigo-50/60 text-indigo-700 rounded-full">{cap}</span>
                    ))}
                  </div>
                )}

                <div className="flex items-center justify-between border-t border-slate-100 pt-3 mt-3">
                  {c.docs_url ? (
                    <a href={c.docs_url} target="_blank" rel="noopener noreferrer" className="text-[11px] text-indigo-700 hover:underline">
                      Docs →
                    </a>
                  ) : <span />}
                  <button
                    onClick={() => deployCurated(c)}
                    disabled={adding === c.id || !registerGate.allowed}
                    title={registerGate.reason ?? 'Register this Agent in the AVA Agent Registry (a real AWS write)'}
                    className="text-xs bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white px-3 py-1.5 rounded-lg font-medium"
                  >
                    {adding === c.id ? 'Deploying…' : 'Deploy to Registry'}
                  </button>
                </div>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
