import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { knowledgeApi } from '../../api/client';
import type { KnowledgeRegistration } from '../../types';
import { useAuth } from '../../auth/AuthContext';

type TabId =
  | 'overview'
  | 'integration'
  | 'interact'
  | 'curation'
  | 'graph'
  | 'policies'
  | 'ontology'
  | 'traces'
  | 'settings';

interface Tab {
  id: TabId;
  label: string;
  version: 'V1' | 'V2' | 'V3';
}

const TABS: Tab[] = [
  { id: 'overview',    label: 'Overview',          version: 'V1' },
  { id: 'integration', label: 'Agent Integration', version: 'V1' },
  { id: 'interact',    label: 'Interact',          version: 'V1' },
  { id: 'curation',    label: 'Curation',          version: 'V1' },
  { id: 'graph',       label: 'Graph Explorer',    version: 'V3' },
  { id: 'policies',    label: 'Policies',          version: 'V3' },
  { id: 'ontology',    label: 'Ontology',          version: 'V3' },
  { id: 'traces',      label: 'Trace Feed',        version: 'V3' },
  { id: 'settings',    label: 'Settings',          version: 'V1' },
];

type UserRole = 'admin' | 'operator' | 'viewer';

/** V1 limitation routing: when a Context write isn't yet implemented over
 *  SigV4, the backend answers 501 with a structured detail containing the
 *  AWS Context console URL. This helper pulls that URL back out and opens
 *  it in a new tab after confirming with the operator. Returns true when
 *  the error was handled this way so callers can skip their fallback
 *  alert()/toast. */
function handleConsoleFallback(err: unknown, action: string): boolean {
  const anyErr = err as { response?: { status?: number; data?: { detail?: unknown } } };
  const detail = anyErr?.response?.data?.detail;
  if (anyErr?.response?.status !== 501 || !detail || typeof detail !== 'object') {
    return false;
  }
  const d = detail as { message?: string; console_url?: string };
  const url = d.console_url;
  const msg = d.message || `${action} isn’t available from AVA yet.`;
  if (url && confirm(`${msg}\n\nOpen the AWS Context console?`)) {
    window.open(url, '_blank', 'noopener,noreferrer');
  } else if (!url) {
    alert(msg);
  }
  return true;
}

function useRole(): UserRole {
  // Match the pattern the rest of the control-plane components use —
  // `user?.role` on the AuthContext user object — rather than decoding
  // the JWT ourselves. Viewer is the safe default when the user is
  // null or carries no role.
  const { user } = useAuth() as { user: { role?: string } | null };
  const r = (user?.role || '').toLowerCase();
  if (r === 'admin') return 'admin';
  if (r === 'operator') return 'operator';
  return 'viewer';
}

// ============================================================================
export default function ContextDetail() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const role = useRole();
  const canWrite = role === 'admin' || role === 'operator';
  const canAdmin = role === 'admin';

  const [reg, setReg] = useState<KnowledgeRegistration | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<TabId>('overview');
  const [notFound, setNotFound] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await knowledgeApi.get(id);
      if (data.type !== 'context') {
        setNotFound(true);
        return;
      }
      setReg(data);
    } catch {
      setNotFound(true);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  if (loading) {
    return <div className="p-10 text-slate-400">Loading…</div>;
  }
  if (notFound || !reg) {
    return (
      <div className="p-10">
        <div className="max-w-2xl mx-auto">
          <h1 className="text-2xl font-semibold text-slate-900">Context not found</h1>
          <p className="text-slate-500 mt-2">The context graph you're looking for is either deleted or you don't have access.</p>
          <Link to="/capabilities/knowledge" className="text-sm text-emerald-600 hover:underline mt-4 inline-block">← Back to Knowledge</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      {/* Soft gradient — emerald/teal accent */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(ellipse 80% 70% at 20% 50%, rgba(209,250,229,0.8) 0%, transparent 60%), radial-gradient(ellipse 60% 80% at 80% 40%, rgba(204,251,241,0.6) 0%, transparent 55%)',
        }}
      />

      <div className="relative max-w-7xl mx-auto px-6 py-10">
        {/* Header */}
        <div className="mb-6 animate-fade-in">
          <Link to="/capabilities/knowledge" className="text-sm text-slate-400 hover:text-slate-600">
            ← Back to Knowledge
          </Link>
          <div className="flex items-center justify-between mt-3">
            <div>
              <div className="flex items-center gap-3">
                <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">{reg.name}</h1>
                <span className="text-[10px] uppercase tracking-wider bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded">Preview</span>
                <span className={`text-[10px] uppercase tracking-wider px-2 py-0.5 rounded ${reg.status === 'ACTIVE' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'}`}>{reg.status}</span>
              </div>
              <p className="text-slate-500 mt-1 max-w-3xl">{reg.description || 'AWS Context knowledge graph over your registered Data Lakes and Knowledge Bases.'}</p>
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div className="border-b border-slate-200 mb-6 overflow-x-auto">
          <div className="flex gap-1">
            {TABS.map(t => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  tab === t.id
                    ? 'border-emerald-600 text-emerald-700'
                    : 'border-transparent text-slate-500 hover:text-slate-700'
                }`}
              >
                {t.label}
                {t.version !== 'V1' && (
                  <span className="ml-1.5 text-[9px] uppercase bg-slate-100 text-slate-500 px-1 py-0.5 rounded">{t.version}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Tab body */}
        {tab === 'overview'     && <OverviewTab reg={reg} canWrite={canWrite} onChanged={load} />}
        {tab === 'integration'  && <IntegrationTab reg={reg} />}
        {tab === 'interact'     && <InteractTab reg={reg} />}
        {tab === 'curation'     && <CurationTab reg={reg} canWrite={canWrite} />}
        {tab === 'graph'        && <GraphExplorerTab reg={reg} />}
        {tab === 'policies'     && <PoliciesTab reg={reg} canAdmin={canAdmin} />}
        {tab === 'ontology'     && <OntologyTab reg={reg} canAdmin={canAdmin} />}
        {tab === 'traces'       && <TracesTab reg={reg} />}
        {tab === 'settings'     && <SettingsTab reg={reg} canWrite={canWrite} onChanged={load} onDeleted={() => navigate('/capabilities/knowledge')} />}
      </div>
    </div>
  );
}

// ============================================================================
// Overview tab
// ============================================================================
function OverviewTab({ reg, canWrite, onChanged }: { reg: KnowledgeRegistration; canWrite: boolean; onChanged: () => void }) {
  const [sources, setSources] = useState<any[]>([]);
  const [eligible, setEligible] = useState<any[]>([]);
  const [addPickerOpen, setAddPickerOpen] = useState(false);
  const [pickedSourceId, setPickedSourceId] = useState('');
  const [pickedDepth, setPickedDepth] = useState<'STANDARD' | 'DEEP'>('STANDARD');

  const attachedSources: any[] = Array.isArray(reg.config.sources) ? (reg.config.sources as any[]) : [];
  const ontology = (reg.config.ontology as string) || 'Data';
  const feedbackOn = (reg.config.agentic_retrieval_feedback as boolean) !== false;

  useEffect(() => {
    (async () => {
      const resp = await knowledgeApi.list();
      const byId = new Map(resp.registrations.map(r => [r.registration_id, r]));
      setSources(attachedSources.map(s => ({ ...s, _reg: byId.get(s.registration_id) })));
    })();
  }, [reg]);

  const openAttach = async () => {
    const resp = await knowledgeApi.listContextEligibleSources();
    const already = new Set(attachedSources.map(s => s.registration_id));
    setEligible(resp.sources.filter(s => !already.has(s.registration_id)));
    setAddPickerOpen(true);
    setPickedSourceId('');
  };

  const commitAttach = async () => {
    if (!pickedSourceId) return;
    try {
      await knowledgeApi.addContextSource(reg.registration_id, {
        registration_id: pickedSourceId,
        extraction_depth: pickedDepth,
      });
      setAddPickerOpen(false);
      onChanged();
    } catch (e) {
      if (!handleConsoleFallback(e, 'Attaching sources after creation')) {
        alert(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const detachSource = async (regId: string) => {
    if (!confirm('Detach this source from the Context graph? Its documents will be removed from the graph.')) return;
    try {
      await knowledgeApi.removeContextSource(reg.registration_id, regId);
      onChanged();
    } catch (e) {
      if (!handleConsoleFallback(e, 'Detaching sources after creation')) {
        alert(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const showAttachBanner = (reg.runtime_id ?? '') !== '' && attachedSources.some(s => s._reg?.type === 'knowledge_base');

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KPI label="Status" value={reg.status} tone="emerald" />
        <KPI label="Ontology" value={ontology} tone="violet" />
        <KPI label="Attached sources" value={String(attachedSources.length)} tone="blue" />
        <KPI label="Agentic feedback" value={feedbackOn ? 'ON' : 'OFF'} tone={feedbackOn ? 'emerald' : 'slate'} />
      </div>

      {/* Attach-after-ingest warning */}
      {showAttachBanner && (
        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
          If any attached Knowledge Base was synced <em>before</em> being added to this Context graph, its documents may not have reached the graph. If your Interact queries return zero graph hits, run the <code>ds-recreate-resync.sh</code> remediation on the affected KB.
        </div>
      )}

      {/* Metadata */}
      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <h3 className="text-sm font-semibold text-slate-700 mb-3">Graph</h3>
        <dl className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2 text-sm">
          <div><dt className="text-slate-400">Graph ID</dt><dd className="font-mono text-slate-800 truncate">{reg.runtime_id || '—'}</dd></div>
          <div><dt className="text-slate-400">Registration</dt><dd className="font-mono text-slate-800">{reg.registration_id}</dd></div>
          <div><dt className="text-slate-400">Created</dt><dd>{reg.created_at?.slice(0, 19).replace('T', ' ')}</dd></div>
          <div><dt className="text-slate-400">Updated</dt><dd>{reg.updated_at?.slice(0, 19).replace('T', ' ')}</dd></div>
        </dl>
      </div>

      {/* Attached sources */}
      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-slate-700">Attached sources</h3>
          {canWrite && (
            <button onClick={openAttach} className="text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-1 hover:bg-emerald-100">
              + Attach source
            </button>
          )}
        </div>
        {sources.length === 0 ? (
          <p className="text-sm text-slate-500">No sources attached.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-400 border-b">
                <th className="py-2 pr-3 font-medium">Source</th>
                <th className="py-2 pr-3 font-medium">Type</th>
                <th className="py-2 pr-3 font-medium">Extraction</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                {canWrite && <th className="py-2 font-medium" />}
              </tr>
            </thead>
            <tbody>
              {sources.map(s => (
                <tr key={s.registration_id} className="border-b last:border-b-0">
                  <td className="py-2 pr-3">{s._reg?.name || s.registration_id}</td>
                  <td className="py-2 pr-3 text-slate-600">{s._reg?.type === 'data_lake' ? 'Data Lake' : s._reg?.type === 'knowledge_base' ? 'Knowledge Base' : '—'}</td>
                  <td className="py-2 pr-3 text-slate-600">{s.extraction_depth || '—'}</td>
                  <td className="py-2 pr-3 text-slate-600">{s._reg?.status || '—'}</td>
                  {canWrite && (
                    <td className="py-2">
                      <button onClick={() => detachSource(s.registration_id)} className="text-xs text-red-700 hover:underline">Detach</button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {addPickerOpen && (
          <div className="mt-4 p-4 bg-slate-50 rounded-xl space-y-3">
            <p className="text-xs font-semibold text-slate-700">Attach another source</p>
            <select value={pickedSourceId} onChange={e => setPickedSourceId(e.target.value)} className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg">
              <option value="">Choose a registered source…</option>
              {eligible.map(s => (
                <option key={s.registration_id} value={s.registration_id}>{s.name} ({s.type})</option>
              ))}
            </select>
            {pickedSourceId && eligible.find(s => s.registration_id === pickedSourceId)?.type === 'knowledge_base' && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-600">Depth:</span>
                <select value={pickedDepth} onChange={e => setPickedDepth(e.target.value as 'STANDARD' | 'DEEP')} className="text-xs px-2 py-1 border border-slate-200 rounded">
                  <option value="STANDARD">Standard</option>
                  <option value="DEEP">Deep</option>
                </select>
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={() => setAddPickerOpen(false)} className="px-3 py-1 text-xs text-slate-600 hover:text-slate-800">Cancel</button>
              <button onClick={commitAttach} disabled={!pickedSourceId} className="px-3 py-1 text-xs bg-emerald-600 text-white rounded disabled:opacity-50">Attach</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * `teal` was being passed by two call sites (Edges, Edge types) and was in NEITHER the
 * union nor the map, so `toneMap[tone]` was `undefined` and those two chips rendered
 * `className="... rounded undefined"` - unstyled, with no error at runtime. Added to both.
 *
 * The map is now TOTAL over `KpiTone` rather than a `Record<string, string>`, which is what
 * made the hole silent: a widened key type accepts any string, so the map could be missing
 * a tone the union allows and nothing would say so. A new tone now fails to compile until
 * it has a colour.
 */
type KpiTone = 'emerald' | 'violet' | 'blue' | 'slate' | 'teal';

function KPI({ label, value, tone }: { label: string; value: string; tone: KpiTone }) {
  const toneMap: Record<KpiTone, string> = {
    emerald: 'bg-emerald-50 text-emerald-700',
    violet:  'bg-violet-50 text-violet-700',
    blue:    'bg-blue-50 text-blue-700',
    slate:   'bg-slate-50 text-slate-700',
    teal:    'bg-teal-50 text-teal-700',
  };
  return (
    <div className="bg-white rounded-xl border border-slate-200 p-4">
      <div className="text-[10px] uppercase tracking-wider text-slate-400">{label}</div>
      <div className={`mt-1 inline-block text-sm font-semibold px-2 py-0.5 rounded ${toneMap[tone]}`}>{value}</div>
    </div>
  );
}

// ============================================================================
// Agent Integration tab
// ============================================================================
function IntegrationTab({ reg }: { reg: KnowledgeRegistration }) {
  const [copied, setCopied] = useState('');
  const graphId = reg.runtime_id || '<graph-id>';
  const region = graphId && graphId.includes('-') ? 'us-east-1' : 'us-east-1';
  const contextMcpUrl = reg.gateway_endpoint || `https://context-mcp.${region}.api.aws/mcp`;

  const mcpJson = JSON.stringify({
    mcpServers: {
      'context-graph': {
        command: 'uvx',
        args: ['mcp-proxy-for-aws', contextMcpUrl, '--service', 'context-mcp', '--region', region],
        env: { AWS_REGION: region },
      },
    },
  }, null, 2);

  const iamJson = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: [
          'context:SearchContextGraph',
          'context:TraverseContextGraph',
          'context:AgenticRetrieve',
          'context:AgenticRetrieveStream',
          'context:CreateChangeSet',
          'context:ListChangeSets',
          'context:GetChangeSet',
          'context:PutTrace',
          'context-mcp:InvokeMcp',
        ],
        Resource: `arn:aws:context:${region}:*:context-graph/${graphId}`,
      },
    ],
  }, null, 2);

  const copy = (label: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <h3 className="text-sm font-semibold text-slate-700 mb-3">Connection details</h3>
        <dl className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2 text-sm">
          <div><dt className="text-slate-400">context-mcp endpoint</dt><dd className="font-mono text-slate-800 truncate">{contextMcpUrl}</dd></div>
          <div><dt className="text-slate-400">Signing service</dt><dd className="font-mono text-slate-800">context-mcp</dd></div>
          <div><dt className="text-slate-400">Region</dt><dd className="font-mono text-slate-800">{region}</dd></div>
          <div><dt className="text-slate-400">Context graph ID</dt><dd className="font-mono text-slate-800 truncate">{graphId}</dd></div>
        </dl>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold text-slate-700">MCP client configuration (user-credential path)</h3>
          <button onClick={() => copy('mcp', mcpJson)} className="text-xs text-emerald-700 hover:underline">{copied === 'mcp' ? 'Copied ✓' : 'Copy'}</button>
        </div>
        <pre className="text-[11px] bg-slate-900 text-slate-100 rounded-lg p-3 overflow-x-auto">{mcpJson}</pre>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold text-slate-700">IAM policy for your agent's role</h3>
          <button onClick={() => copy('iam', iamJson)} className="text-xs text-emerald-700 hover:underline">{copied === 'iam' ? 'Copied ✓' : 'Copy'}</button>
        </div>
        <pre className="text-[11px] bg-slate-900 text-slate-100 rounded-lg p-3 overflow-x-auto">{iamJson}</pre>
        <p className="text-xs text-slate-500 mt-3">
          The AgentCore Gateway path for AVA-deployed agents (Search + Traverse only, no AgenticRetrieve) is planned for V2. Today, agents that need AgenticRetrieve must call the context-mcp endpoint directly as their own IAM principal.
        </p>
      </div>
    </div>
  );
}

// ============================================================================
// Interact tab — chat-like UI against the graph
// ============================================================================
type HistoryItem = {
  tool: string;
  query: string;
  response: any;
  ts: string;
  error?: string;
};

// Unwrap the MCP envelope ``{content: [{type:"text", text}]}`` down to the
// decoded JSON (or string) the tool actually returned. Falls back to the
// raw response when the envelope shape doesn't match.
function unwrapMcpContent(resp: any): any {
  if (!resp) return resp;
  const content = resp?.content;
  if (!Array.isArray(content) || content.length === 0) return resp;
  const first = content[0];
  const text = first?.text;
  if (typeof text !== 'string') return resp;
  // Most tools emit JSON text; AgenticRetrieve emits a natural-language
  // answer. Return parsed JSON when possible, raw string otherwise.
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Flatten Context's typed ``{stringValue: "..."}`` wrappers to plain values
// for display. A caller that needs the raw envelope can skip this.
function flattenCtxProps(p: unknown): Record<string, string> {
  if (!p || typeof p !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    if (v && typeof v === 'object') {
      const vv = v as Record<string, unknown>;
      for (const kind of ['stringValue', 'numberValue', 'booleanValue'] as const) {
        if (kind in vv) { out[k] = String(vv[kind]); break; }
      }
      if (!(k in out)) out[k] = JSON.stringify(v).slice(0, 120);
    } else if (v !== null && v !== undefined) {
      out[k] = String(v);
    }
  }
  return out;
}

// Short-label a context nodeId that looks like
// ``dynamoDbTable:arn%3Aaws%3A...%3Atable%2Fname``. Decode, take the last
// segment of the ARN, strip the type prefix.
function shortNodeId(id: string): string {
  if (!id) return '';
  try {
    const dec = decodeURIComponent(id);
    const tail = dec.split(/[:/]/).filter(Boolean).pop() || dec;
    return tail;
  } catch {
    return id;
  }
}

// Render a Context tool response in a way a human can read.
// - Search / Traverse: a table of items (name, type, rank, key props)
// - AgenticRetrieve: the prose answer preserved as a paragraph
// - Anything else: collapsible JSON
function RenderContextResponse({ tool: _tool, response }: { tool: string; response: any }) {
  const [showRaw, setShowRaw] = useState(false);
  const unwrapped = unwrapMcpContent(response);
  // AgenticRetrieve returns ``{answer, citations}``: pull the prose out into
  // a string so the markdown-ish branch below renders a human answer rather
  // than a JSON blob with ``answer:`` baked into the text.
  const answerText: string | null =
    (unwrapped && typeof unwrapped === 'object' && typeof (unwrapped as any).answer === 'string')
      ? (unwrapped as any).answer
      : null;
  const items: any[] | null = (unwrapped && typeof unwrapped === 'object' && Array.isArray((unwrapped as any).items))
    ? (unwrapped as any).items
    : null;

  if (answerText !== null) {
    return (
      <div>
        <div className="whitespace-pre-wrap text-sm leading-relaxed text-slate-800 bg-slate-50 rounded-lg p-4 border border-slate-100">
          {answerText}
        </div>
        <button onClick={() => setShowRaw(s => !s)} className="mt-2 text-[11px] text-slate-400 hover:text-slate-600">
          {showRaw ? 'Hide raw JSON' : 'Show raw JSON (incl. citations)'}
        </button>
        {showRaw && (
          <pre className="text-[11px] bg-slate-50 rounded p-3 overflow-x-auto max-h-80 mt-1">{JSON.stringify(response, null, 2)}</pre>
        )}
      </div>
    );
  }

  // Pure-string response (older tool shapes).
  if (typeof unwrapped === 'string') {
    return (
      <div className="prose prose-sm max-w-none">
        <div className="whitespace-pre-wrap text-sm text-slate-700 bg-slate-50 rounded p-3 border border-slate-100">
          {unwrapped}
        </div>
        <button onClick={() => setShowRaw(s => !s)} className="mt-2 text-[11px] text-slate-400 hover:text-slate-600">
          {showRaw ? 'Hide raw JSON' : 'Show raw JSON'}
        </button>
        {showRaw && (
          <pre className="text-[11px] bg-slate-50 rounded p-3 overflow-x-auto max-h-80 mt-1">{JSON.stringify(response, null, 2)}</pre>
        )}
      </div>
    );
  }

  // Search / Traverse: table of entity items.
  if (items) {
    if (items.length === 0) {
      return <p className="text-sm text-slate-500 italic">No matches.</p>;
    }
    return (
      <div className="space-y-2">
        <p className="text-xs text-slate-500">{items.length} result{items.length === 1 ? '' : 's'}</p>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-500 border-b border-slate-100">
                <th className="text-left py-1.5 pr-3 font-semibold">Name</th>
                <th className="text-left py-1.5 pr-3 font-semibold">Type</th>
                <th className="text-right py-1.5 pr-3 font-semibold">Rank</th>
                <th className="text-left py-1.5 font-semibold">Key properties</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it: any, i: number) => {
                const nodeId = String(it?.nodeId ?? '');
                const props = flattenCtxProps(it?.properties);
                const nameRaw = props.name || props.description || shortNodeId(nodeId);
                const name = String(nameRaw).slice(0, 100);
                const type = String(props.nodeType || it?.entityType || '').replace(/^AWS::CONTEXT::/, '');
                const rank = typeof it?.rank === 'number' ? it.rank.toFixed(3) : '—';
                const keyOrder = ['description', 'location', 'owner', 'status', 'size', 'count', 'arn'];
                const shownKeys = keyOrder.filter(k => k !== 'name' && k in props).slice(0, 3);
                return (
                  <tr key={nodeId || i} className="border-b border-slate-50 align-top hover:bg-slate-50/60">
                    <td className="py-1.5 pr-3 font-medium text-slate-800 break-words max-w-[240px]">{name}</td>
                    <td className="py-1.5 pr-3">
                      {type && (
                        <span className="inline-block px-1.5 py-0.5 text-[10px] rounded font-mono"
                              style={{ background: typeColour(it?.properties?.nodeType?.stringValue ?? '') + '22', color: typeColour(it?.properties?.nodeType?.stringValue ?? '') }}>
                          {type}
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 pr-3 text-right font-mono text-slate-500 tabular-nums">{rank}</td>
                    <td className="py-1.5 text-slate-600">
                      {shownKeys.length === 0 ? (
                        <span className="text-slate-300">—</span>
                      ) : shownKeys.map(k => (
                        <div key={k} className="text-[11px]">
                          <span className="text-slate-400">{k}: </span>
                          <span className="break-words">{String(props[k]).slice(0, 100)}</span>
                        </div>
                      ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <button onClick={() => setShowRaw(s => !s)} className="text-[11px] text-slate-400 hover:text-slate-600">
          {showRaw ? 'Hide raw JSON' : 'Show raw JSON'}
        </button>
        {showRaw && (
          <pre className="text-[11px] bg-slate-50 rounded p-3 overflow-x-auto max-h-80">{JSON.stringify(response, null, 2)}</pre>
        )}
      </div>
    );
  }

  // Fallback — unknown shape, keep JSON view.
  return (
    <pre className="text-[11px] bg-slate-50 rounded p-3 overflow-x-auto max-h-80">{JSON.stringify(response, null, 2)}</pre>
  );
}

function InteractTab({ reg }: { reg: KnowledgeRegistration }) {
  // Default to AgenticRetrieve so the Interact tab leads with a natural-
  // language answer (synthesized by Context) rather than a raw list of
  // catalog node matches. Keyword search and traversal remain available as
  // advanced tools for operator workflows.
  const [tool, setTool] = useState<'SearchContextGraph' | 'TraverseContextGraph' | 'AgenticRetrieve'>('AgenticRetrieve');
  const [query, setQuery] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [sending, setSending] = useState(false);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  const send = async () => {
    if (!query && tool !== 'TraverseContextGraph') return;
    setSending(true);
    const extra = tool === 'TraverseContextGraph' ? { nodeId } : {};
    try {
      const resp = await knowledgeApi.invokeContext(reg.registration_id, { tool, query, extra_params: extra });
      setHistory(h => [{ tool, query, response: resp, ts: new Date().toISOString() }, ...h]);
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      let errMsg: string;
      if (typeof detail === 'string' && detail) {
        errMsg = detail;
      } else if (detail && typeof detail === 'object') {
        // Structured detail from the backend: {message, console_url, mcp_endpoint?}.
        // Flatten to a readable string — rendering the raw object gives
        // "[object Object]" in a <div>{h.error}</div>.
        const d = detail as { message?: string; console_url?: string; mcp_endpoint?: string };
        errMsg = [
          d.message || 'Call failed',
          d.mcp_endpoint ? ` · MCP: ${d.mcp_endpoint}` : '',
          d.console_url ? ` · Open: ${d.console_url}` : '',
        ].join('');
      } else {
        errMsg = e?.message || 'Call failed';
      }
      // Belt-and-suspenders: if anything upstream produced a non-string,
      // coerce via JSON so the UI never renders "[object Object]".
      const safeMsg = typeof errMsg === 'string' ? errMsg : (() => { try { return JSON.stringify(errMsg); } catch { return 'Call failed'; } })();
      setHistory(h => [{ tool, query, response: null, error: safeMsg, ts: new Date().toISOString() }, ...h]);
    } finally {
      setSending(false);
      setQuery('');
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <div className="flex items-center gap-3 mb-3">
          <label className="text-xs text-slate-600">Tool:</label>
          <select value={tool} onChange={e => setTool(e.target.value as any)} className="text-xs px-2 py-1 border border-slate-200 rounded">
            <option value="AgenticRetrieve">Ask a question (natural language)</option>
            <option value="SearchContextGraph">Search catalog (keyword)</option>
            <option value="TraverseContextGraph">Traverse from node (advanced)</option>
          </select>
        </div>
        {tool === 'TraverseContextGraph' && (
          <input
            placeholder="Start node id"
            value={nodeId}
            onChange={e => setNodeId(e.target.value)}
            className="w-full mb-2 px-3 py-2 border border-slate-200 rounded-lg text-sm"
          />
        )}
        {tool !== 'TraverseContextGraph' && (
          <div className="mb-2 flex items-center gap-2">
            <label className="text-xs text-slate-500 whitespace-nowrap">Sample queries:</label>
            <select
              value=""
              onChange={e => { if (e.target.value) setQuery(e.target.value); }}
              className="flex-1 text-xs px-2 py-1 border border-slate-200 rounded bg-slate-50"
            >
              <option value="">— pick one or type below —</option>
              {(tool === 'AgenticRetrieve'
                ? [
                    'What are the top 5 risk exposures and which counterparties are driving them?',
                    'Which FX trades last week triggered compliance alerts, and why?',
                    'Summarize trading activity in EUR/USD for the past 24 hours.',
                    'Which counterparties have the highest aggregate exposure across trading and risk?',
                    'List the top settlement failures in the risk data lake with their amounts.',
                    'Show me every trade linked to a high-severity alert.',
                  ]
                : [
                    'transactions over 1,000,000 USD',
                    'FX trades for EUR/USD',
                    'high-severity risk alerts',
                    'counterparty exposure by region',
                    'unsettled trades last 7 days',
                    'alerts linked to counterparty ABC',
                  ]
              ).map(q => (
                <option key={q} value={q}>{q}</option>
              ))}
            </select>
          </div>
        )}
        <div className="flex gap-2">
          <input
            placeholder={tool === 'AgenticRetrieve' ? 'Ask a question…' : tool === 'TraverseContextGraph' ? 'Optional: filter terms' : 'Enter query terms…'}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !sending) send(); }}
            className="flex-1 px-3 py-2 border border-slate-200 rounded-lg text-sm"
          />
          <button onClick={send} disabled={sending} className="px-4 py-2 bg-emerald-600 text-white text-sm rounded-lg disabled:opacity-50">
            {sending ? 'Running…' : 'Run'}
          </button>
        </div>
        <p className="text-[11px] text-slate-400 mt-2">Runs as the Control Plane task role — not your user identity.</p>
      </div>

      <div className="space-y-3">
        {history.map((h, i) => (
          <div key={i} className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-xs text-slate-500 mb-2">
              <span className="font-mono">{h.tool}</span>
              <span>{new Date(h.ts).toLocaleTimeString()}</span>
            </div>
            {h.query && <div className="text-sm text-slate-700 mb-2">{h.query}</div>}
            {h.error ? (
              <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">{h.error}</div>
            ) : (
              <RenderContextResponse tool={h.tool} response={h.response} />
            )}
          </div>
        ))}
        {history.length === 0 && (
          <p className="text-sm text-slate-400 text-center py-10">No calls yet. Pick a tool and run a query.</p>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Curation tab — pending change sets + policies (read-only V1)
// ============================================================================
function CurationTab({ reg, canWrite }: { reg: KnowledgeRegistration; canWrite: boolean }) {
  const [changeSets, setChangeSets] = useState<any[]>([]);
  const [note, setNote] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [actingId, setActingId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await knowledgeApi.listChangeSets(reg.registration_id);
      setChangeSets(resp.change_sets);
      setNote(resp.note);
    } catch {
      setChangeSets([]);
    } finally {
      setLoading(false);
    }
  }, [reg.registration_id]);

  useEffect(() => { load(); }, [load]);

  const approve = async (csId: string) => {
    setActingId(csId);
    try {
      await knowledgeApi.approveChangeSet(reg.registration_id, csId);
      await load();
    } catch (e) {
      if (!handleConsoleFallback(e, 'Approving change sets')) {
        alert(e instanceof Error ? e.message : String(e));
      }
    } finally { setActingId(''); }
  };

  const reject = async (csId: string) => {
    setActingId(csId);
    try {
      await knowledgeApi.rejectChangeSet(reg.registration_id, csId);
      await load();
    } catch (e) {
      if (!handleConsoleFallback(e, 'Rejecting change sets')) {
        alert(e instanceof Error ? e.message : String(e));
      }
    } finally { setActingId(''); }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <h3 className="text-sm font-semibold text-slate-700 mb-3">Pending change sets</h3>
        {loading ? (
          <p className="text-sm text-slate-400">Loading…</p>
        ) : changeSets.length === 0 ? (
          <p className="text-sm text-slate-500">{note || 'No pending changes.'}</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-400 border-b">
                <th className="py-2 pr-3 font-medium">Change set</th>
                <th className="py-2 pr-3 font-medium">Origin</th>
                <th className="py-2 pr-3 font-medium">Type</th>
                <th className="py-2 pr-3 font-medium">Created</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                {canWrite && <th className="py-2 font-medium" />}
              </tr>
            </thead>
            <tbody>
              {changeSets.map((cs: any, idx: number) => {
                const csId = cs.id || cs.changeSetId || `cs-${idx}`;
                return (
                  <tr key={csId} className="border-b last:border-b-0">
                    <td className="py-2 pr-3 font-mono text-[11px]">{csId}</td>
                    <td className="py-2 pr-3">{cs.origin || '—'}</td>
                    <td className="py-2 pr-3">{cs.changeType || cs.type || '—'}</td>
                    <td className="py-2 pr-3">{(cs.createdAt || '').slice(0, 19).replace('T', ' ')}</td>
                    <td className="py-2 pr-3">{cs.status || 'PENDING'}</td>
                    {canWrite && (
                      <td className="py-2 flex gap-2">
                        <button onClick={() => approve(csId)} disabled={actingId === csId} className="text-xs text-emerald-700 hover:underline disabled:opacity-50">Approve</button>
                        <button onClick={() => reject(csId)} disabled={actingId === csId} className="text-xs text-red-700 hover:underline disabled:opacity-50">Reject</button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <h3 className="text-sm font-semibold text-slate-700 mb-2">Curation policy</h3>
        <p className="text-sm text-slate-500">
          Default policy: <strong>hold every change for review</strong>. Full policy editing lands in V3.
        </p>
      </div>
    </div>
  );
}

// ============================================================================
// V3 — Graph Explorer / Policies / Ontology / Trace Feed
// ============================================================================
//
// Each tab calls the preview-degrade endpoint it is paired with. When the
// Context SDK is not loaded on the backend, those routes return `live: false`
// with a `note` — we surface the note inline rather than erroring.

// ============================================================================
// InteractiveGraph — shared SVG renderer with drag + pan + zoom.
//
// No d3 / react-flow dependency (project only has recharts). The layout is a
// deterministic radial-by-type arrangement; after mount, node positions are
// mutable state and can be dragged, and the viewBox is panned / zoomed via
// pointer gestures. ``onSelect`` and ``selected`` are optional; when omitted
// the graph is drag-only.
// ============================================================================
interface GraphNode { id: string; type: string; label?: string }
interface GraphEdge { from: string; to: string; type?: string }

function InteractiveGraph({
  nodes,
  edges,
  width = 720,
  height = 480,
  selected,
  onSelect,
  highlightNeighbors = true,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  width?: number;
  height?: number;
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  highlightNeighbors?: boolean;
}) {
  // Deterministic initial layout: concentric rings by node type, most-common
  // type on the inner ring. Nodes within a ring are evenly spaced in angle,
  // each ring offset slightly so edges don't overlap across types.
  const initialPositions = (() => {
    const byType = new Map<string, GraphNode[]>();
    for (const n of nodes) {
      const arr = byType.get(n.type) ?? [];
      arr.push(n);
      byType.set(n.type, arr);
    }
    const types = [...byType.keys()].sort(
      (a, b) => (byType.get(b)?.length ?? 0) - (byType.get(a)?.length ?? 0),
    );
    const cx = width / 2;
    const cy = height / 2;
    const ringCount = Math.max(1, types.length);
    const rStep = Math.min(width, height) / (2 * (ringCount + 1));
    const positions = new Map<string, { x: number; y: number }>();
    types.forEach((t, ringIdx) => {
      const r = rStep * (ringIdx + 1);
      const ns = byType.get(t) || [];
      const step = (2 * Math.PI) / Math.max(1, ns.length);
      const offset = (ringIdx * 0.37) % (Math.PI * 2);
      ns.forEach((n, i) => {
        positions.set(n.id, {
          x: cx + r * Math.cos(offset + i * step),
          y: cy + r * Math.sin(offset + i * step),
        });
      });
    });
    return positions;
  })();

  // Keyed by a signature of the node ids so an entirely new graph resets
  // the layout, but a selection change does not.
  const nodeKey = nodes.map(n => n.id).join('|');
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(initialPositions);
  const lastKeyRef = useRef(nodeKey);
  if (lastKeyRef.current !== nodeKey) {
    lastKeyRef.current = nodeKey;
    setPositions(initialPositions);
  }

  const [viewBox, setViewBox] = useState({ x: 0, y: 0, w: width, h: height });
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<
    | { kind: 'node'; id: string }
    | { kind: 'pan'; startX: number; startY: number; startVB: { x: number; y: number; w: number; h: number } }
    | null
  >(null);

  const screenToSvg = (clientX: number, clientY: number): { x: number; y: number } => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    return {
      x: viewBox.x + ((clientX - rect.left) / rect.width) * viewBox.w,
      y: viewBox.y + ((clientY - rect.top) / rect.height) * viewBox.h,
    };
  };

  const onPointerDownNode = (id: string) => (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = { kind: 'node', id };
  };
  const onPointerDownBg = (e: React.PointerEvent) => {
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = { kind: 'pan', startX: e.clientX, startY: e.clientY, startVB: viewBox };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    if (d.kind === 'node') {
      const p = screenToSvg(e.clientX, e.clientY);
      setPositions(prev => {
        const next = new Map(prev);
        next.set(d.id, p);
        return next;
      });
    } else {
      const svg = svgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      const dxScreen = e.clientX - d.startX;
      const dyScreen = e.clientY - d.startY;
      setViewBox({
        x: d.startVB.x - (dxScreen / rect.width) * d.startVB.w,
        y: d.startVB.y - (dyScreen / rect.height) * d.startVB.h,
        w: d.startVB.w,
        h: d.startVB.h,
      });
    }
  };
  const onPointerUp = () => { dragRef.current = null; };
  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    // Zoom toward the cursor, clamped so a user can't lose the graph entirely.
    const scale = e.deltaY < 0 ? 0.85 : 1.18;
    const px = viewBox.x + ((e.clientX - rect.left) / rect.width) * viewBox.w;
    const py = viewBox.y + ((e.clientY - rect.top) / rect.height) * viewBox.h;
    const newW = Math.min(width * 8, Math.max(width * 0.2, viewBox.w * scale));
    const newH = Math.min(height * 8, Math.max(height * 0.2, viewBox.h * scale));
    setViewBox({
      x: px - ((e.clientX - rect.left) / rect.width) * newW,
      y: py - ((e.clientY - rect.top) / rect.height) * newH,
      w: newW,
      h: newH,
    });
  };

  const neighborIds = (() => {
    if (!selected || !highlightNeighbors) return new Set<string>();
    const s = new Set<string>();
    for (const e of edges) {
      if (e.from === selected) s.add(e.to);
      if (e.to === selected) s.add(e.from);
    }
    return s;
  })();

  const reset = () => {
    setPositions(initialPositions);
    setViewBox({ x: 0, y: 0, w: width, h: height });
  };

  return (
    <div className="relative">
      <div className="absolute top-2 right-2 z-10 flex gap-1">
        <button
          onClick={reset}
          title="Reset layout and zoom"
          className="text-[11px] px-2 py-1 bg-white/90 border border-slate-200 rounded text-slate-600 hover:bg-white"
        >
          Reset view
        </button>
      </div>
      <svg
        ref={svgRef}
        viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`}
        className="w-full h-auto bg-slate-50 rounded-lg border border-slate-100 touch-none"
        style={{ cursor: dragRef.current?.kind === 'pan' ? 'grabbing' : 'grab' }}
        onPointerDown={onPointerDownBg}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
        onWheel={onWheel}
      >
        {edges.map((e, i) => {
          const a = positions.get(e.from);
          const b = positions.get(e.to);
          if (!a || !b) return null;
          const faded = selected && e.from !== selected && e.to !== selected;
          return (
            <line
              key={`e${i}`}
              x1={a.x} y1={a.y} x2={b.x} y2={b.y}
              stroke={faded ? '#e2e8f0' : '#94a3b8'}
              strokeOpacity={faded ? 0.3 : 0.6}
              strokeWidth={faded ? 0.7 : 1}
            >
              <title>{e.type || ''}</title>
            </line>
          );
        })}
        {nodes.map((n) => {
          const p = positions.get(n.id);
          if (!p) return null;
          const isSel = selected === n.id;
          const dim = selected ? !(isSel || neighborIds.has(n.id)) : false;
          return (
            <g
              key={n.id}
              transform={`translate(${p.x} ${p.y})`}
              onPointerDown={onPointerDownNode(n.id)}
              onClick={(e) => { e.stopPropagation(); onSelect?.(isSel ? null : n.id); }}
              style={{ cursor: 'move' }}
            >
              <circle
                r={isSel ? 7 : 5}
                fill={typeColour(n.type)}
                stroke={isSel ? '#0f172a' : '#ffffff'}
                strokeWidth={isSel ? 2 : 1.2}
                opacity={dim ? 0.25 : 1}
              >
                <title>{`${n.label || n.id}\n${shortType(n.type)}`}</title>
              </circle>
              {isSel && n.label && (
                <text x={10} y={4} fontSize={11} fill="#0f172a" style={{ pointerEvents: 'none' }}>
                  {String(n.label).slice(0, 60)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <p className="mt-1 text-[10px] text-slate-400">Drag nodes · drag background to pan · scroll to zoom</p>
    </div>
  );
}

// Deterministic colour per node type — no palette dependency, just hash-to-hue.
// Returns a hex string close to Tailwind's slate/emerald/indigo families so it
// reads next to the rest of the UI.
function typeColour(t: string): string {
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `hsl(${hue} 65% 45%)`;
}

// Short-label a long AWS::CONTEXT::xxx typeName for chips and legends.
function shortType(t: string): string {
  const parts = t.split('::');
  return parts.length > 1 ? parts[parts.length - 1] : t;
}

// Ontology entries carry their JSON Schema as a nested string field.
// Defensive parse — returns null rather than throwing on malformed JSON
// so a bad schema on one type cannot crash the whole Ontology tab.
function ontologyParseSchema(raw: unknown): { properties?: Record<string, { enum?: string[] }>; required?: string[] } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function GraphExplorerTab({ reg }: { reg: KnowledgeRegistration }) {
  const [stats, setStats] = useState<{
    live: boolean;
    node_count: number;
    edge_count: number;
    top_types: Array<{ type: string; count: number }>;
    note?: string;
  } | null>(null);
  const [graph, setGraph] = useState<{
    live: boolean;
    nodes: Array<{ id: string; type: string; label: string; rank: number; properties: Record<string, string> }>;
    edges: Array<{ from: string; to: string; type: string }>;
    total_nodes: number;
    total_edges: number;
    truncated: boolean;
    note?: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const [s, g] = await Promise.all([
        knowledgeApi.getGraphStats(reg.registration_id),
        knowledgeApi.getGraphData(reg.registration_id, 80),
      ]);
      setStats(s);
      setGraph(g);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [reg.registration_id]);

  useEffect(() => { load(); }, [load]);

  const selectedNode = selected ? graph?.nodes.find(n => n.id === selected) ?? null : null;
  // Legend order: most-common type first, so the first chips match the
  // densest inner ring in the InteractiveGraph layout.
  const types = (() => {
    if (!graph) return [] as string[];
    const counts = new Map<string, number>();
    for (const n of graph.nodes) counts.set(n.type, (counts.get(n.type) ?? 0) + 1);
    return [...counts.keys()].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0));
  })();

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-700">Graph Explorer</h3>
          <button onClick={load} className="text-xs text-emerald-700 hover:underline">Refresh</button>
        </div>
        <p className="text-xs text-slate-500">
          Node and edge counts for <code className="font-mono">{reg.runtime_id || '—'}</code>.
        </p>
        {loading && <p className="text-xs text-slate-400">Loading…</p>}
        {err && <p className="text-xs text-red-600">Failed to load: {err}</p>}
        {!loading && !err && stats && (
          <>
            {!stats.live && stats.note && (
              <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
                {stats.note}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <KPI label="Nodes"  value={Number(stats.node_count).toLocaleString()} tone="emerald" />
              <KPI label="Edges"  value={Number(stats.edge_count).toLocaleString()} tone="teal" />
            </div>
          </>
        )}
      </div>

      {graph && graph.nodes.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-6">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-700">
              Graph view
              <span className="ml-2 text-xs font-normal text-slate-400">
                {graph.nodes.length} of {graph.total_nodes} nodes · {graph.edges.length} edges
                {graph.truncated ? ' · truncated' : ''}
              </span>
            </h3>
            {selected && (
              <button onClick={() => setSelected(null)} className="text-xs text-slate-500 hover:text-slate-700">
                Clear selection
              </button>
            )}
          </div>
          <div className="flex gap-4 flex-wrap">
            <div className="flex-1 min-w-[320px]">
              <InteractiveGraph
                nodes={graph.nodes}
                edges={graph.edges}
                selected={selected}
                onSelect={setSelected}
              />
            </div>
            <div className="w-full md:w-60 shrink-0 space-y-2">
              <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Legend</h4>
              <div className="space-y-1">
                {types.slice(0, 10).map(t => (
                  <div key={t} className="flex items-center gap-2 text-xs">
                    <span className="inline-block w-3 h-3 rounded-full" style={{ background: typeColour(t) }} />
                    <span className="text-slate-700 font-mono">{shortType(t)}</span>
                  </div>
                ))}
                {types.length > 10 && (
                  <p className="text-[10px] text-slate-400">+{types.length - 10} more</p>
                )}
              </div>
              {selectedNode && (
                <div className="mt-4 pt-3 border-t border-slate-100">
                  <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1">Selected</h4>
                  <p className="text-sm font-medium text-slate-800 break-words">{selectedNode.label}</p>
                  <p className="text-[11px] font-mono text-slate-500 mb-2">{shortType(selectedNode.type)}</p>
                  {Object.entries(selectedNode.properties).slice(0, 5).map(([k, v]) => (
                    <div key={k} className="text-[11px] text-slate-600">
                      <span className="text-slate-400">{k}: </span>
                      <span className="break-words">{String(v).slice(0, 80)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {graph && graph.nodes.length === 0 && !loading && (
        <div className="bg-white rounded-xl border border-slate-200 p-6">
          <p className="text-xs text-slate-400">No nodes yet. Ingestion may still be running.</p>
        </div>
      )}

      <div className="bg-white rounded-xl border border-slate-200 p-6">
        <h3 className="text-sm font-semibold text-slate-700 mb-3">Top node types</h3>
        {!stats || stats.top_types.length === 0 ? (
          <p className="text-xs text-slate-400">No type distribution yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500">
              <tr>
                <th className="text-left py-1">Type</th>
                <th className="text-right py-1">Count</th>
              </tr>
            </thead>
            <tbody>
              {stats.top_types.map(t => (
                <tr key={t.type} className="border-t border-slate-100">
                  <td className="py-1 font-mono text-xs">
                    <span className="inline-block w-2 h-2 rounded-full mr-2 align-middle" style={{ background: typeColour(t.type) }} />
                    {t.type}
                  </td>
                  <td className="py-1 text-right">{Number(t.count).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function PoliciesTab({ reg, canAdmin }: { reg: KnowledgeRegistration; canAdmin: boolean }) {
  const [policies, setPolicies] = useState<Array<Record<string, unknown>>>([]);
  const [note, setNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [action, setAction] = useState<'HOLD_FOR_REVIEW' | 'AUTO_APPROVE' | 'AUTO_REJECT'>('HOLD_FOR_REVIEW');
  const [origins, setOrigins] = useState<string[]>(['INGESTION']);
  const [changeTypes, setChangeTypes] = useState<string[]>(['ADD', 'EDIT']);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const r = await knowledgeApi.listContextPolicies(reg.registration_id);
      setPolicies(r.policies);
      setNote(r.note || null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [reg.registration_id]);

  useEffect(() => { load(); }, [load]);

  const toggle = (list: string[], v: string, set: (x: string[]) => void) =>
    set(list.includes(v) ? list.filter(x => x !== v) : [...list, v]);

  const create = async () => {
    if (!name.trim() || origins.length === 0 || changeTypes.length === 0) return;
    setSaving(true);
    try {
      await knowledgeApi.createContextPolicy(reg.registration_id, {
        name: name.trim(),
        origins,
        change_types: changeTypes,
        action,
      });
      setName('');
      await load();
    } catch (e) {
      if (!handleConsoleFallback(e, 'Creating curation policies')) {
        alert(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const destroy = async (pid: string) => {
    if (!confirm(`Delete policy ${pid}? Pending change sets will fall back to the next most restrictive policy.`)) return;
    try {
      await knowledgeApi.deleteContextPolicy(reg.registration_id, pid);
      await load();
    } catch (e) {
      if (!handleConsoleFallback(e, 'Deleting curation policies')) {
        alert(e instanceof Error ? e.message : String(e));
      }
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-700">Curation policies</h3>
          <button onClick={load} className="text-xs text-emerald-700 hover:underline">Refresh</button>
        </div>
        {loading && <p className="text-xs text-slate-400">Loading…</p>}
        {err && <p className="text-xs text-red-600">Failed to load: {err}</p>}
        {note && (
          <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">{note}</div>
        )}
        {!loading && !err && policies.length === 0 && (
          <p className="text-xs text-slate-500">No custom policies yet. The default <em>hold-everything-for-review</em> policy applies.</p>
        )}
        {policies.length > 0 && (
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500">
              <tr>
                <th className="text-left py-1">Name</th>
                <th className="text-left py-1">Action</th>
                <th className="text-left py-1">Origins</th>
                <th className="text-left py-1">Change types</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {policies.map((p, idx) => {
                const pid = String(p.id ?? p.policyId ?? idx);
                return (
                  <tr key={pid} className="border-t border-slate-100">
                    <td className="py-1 font-mono text-xs">{String(p.name ?? pid)}</td>
                    <td className="py-1 text-xs">{String(p.action ?? '')}</td>
                    <td className="py-1 text-xs">{Array.isArray(p.origins) ? (p.origins as string[]).join(', ') : ''}</td>
                    <td className="py-1 text-xs">{Array.isArray(p.changeTypes) ? (p.changeTypes as string[]).join(', ') : ''}</td>
                    <td className="py-1 text-right">
                      {canAdmin && (
                        <button onClick={() => destroy(pid)} className="text-xs text-red-600 hover:underline">Delete</button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {canAdmin ? (
        <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
          <h3 className="text-sm font-semibold text-slate-700">New policy</h3>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-slate-600 col-span-2">
              Name
              <input value={name} onChange={e => setName(e.target.value)} className="mt-1 w-full px-3 py-2 border border-slate-200 rounded-lg text-sm" placeholder="e.g. hold-ingestion-adds" />
            </label>
            <label className="text-xs text-slate-600">
              Action
              <select value={action} onChange={e => setAction(e.target.value as typeof action)} className="mt-1 w-full px-3 py-2 border border-slate-200 rounded-lg text-sm">
                <option value="HOLD_FOR_REVIEW">Hold for review</option>
                <option value="AUTO_APPROVE">Auto-approve</option>
                <option value="AUTO_REJECT">Auto-reject</option>
              </select>
            </label>
            <div className="text-xs text-slate-600">
              <div>Origins</div>
              <div className="mt-1 flex flex-wrap gap-2">
                {['INGESTION', 'AUDIT', 'FEEDBACK'].map(o => (
                  <label key={o} className={`px-2 py-1 border rounded-md cursor-pointer ${origins.includes(o) ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-slate-200 text-slate-600'}`}>
                    <input type="checkbox" className="hidden" checked={origins.includes(o)} onChange={() => toggle(origins, o, setOrigins)} />
                    {o}
                  </label>
                ))}
              </div>
            </div>
            <div className="text-xs text-slate-600 col-span-2">
              <div>Change types</div>
              <div className="mt-1 flex flex-wrap gap-2">
                {['ADD', 'EDIT', 'DELETE', 'DEDUPE'].map(c => (
                  <label key={c} className={`px-2 py-1 border rounded-md cursor-pointer ${changeTypes.includes(c) ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-slate-200 text-slate-600'}`}>
                    <input type="checkbox" className="hidden" checked={changeTypes.includes(c)} onChange={() => toggle(changeTypes, c, setChangeTypes)} />
                    {c}
                  </label>
                ))}
              </div>
            </div>
          </div>
          <div className="flex justify-end">
            <button
              disabled={saving || !name.trim() || origins.length === 0 || changeTypes.length === 0}
              onClick={create}
              className="px-3 py-2 bg-emerald-600 text-white text-sm rounded-lg hover:bg-emerald-700 disabled:bg-slate-300"
            >
              {saving ? 'Creating…' : 'Create policy'}
            </button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-slate-400">Only admins can create or delete policies.</p>
      )}
    </div>
  );
}

function OntologyTab({ reg, canAdmin }: { reg: KnowledgeRegistration; canAdmin: boolean }) {
  const [content, setContent] = useState('');
  const [name, setName] = useState((reg.config.custom_ontology_name as string) || 'custom');
  const [ontSelected, setOntSelected] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [detailErr, setDetailErr] = useState<string | null>(null);

  // Map AVA-side ontology display name to AWS Context slug.
  const builtinSlug = (((reg.config.ontology as string) || 'Data')
    .toLowerCase()
    .replace(/\s+/g, '-'));

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await knowledgeApi.getContextOntology(builtinSlug);
        if (!cancelled) {
          setDetail(r);
          setDetailErr(null);
        }
      } catch (e: any) {
        if (!cancelled) {
          setDetailErr(e?.response?.data?.detail || e?.message || 'Could not fetch ontology detail');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [builtinSlug]);

  // Post-GA (2026-12) the ontology payload wraps node / edge type defs inside
  // a ``template`` field that is itself a JSON string — ``Ontology.NodeTypeDefs``
  // and ``Ontology.EdgeTypeDefs`` under that. Each entry carries ``typeName``
  // rather than ``label`` / ``name`` / ``id``, so we also surface it under
  // ``label`` for the existing rendering fallback chain.
  const parsedTemplate = (() => {
    const raw = (detail as Record<string, unknown> | null)?.template;
    if (typeof raw !== 'string') return null;
    try { return JSON.parse(raw) as { Ontology?: { NodeTypeDefs?: unknown; EdgeTypeDefs?: unknown } }; }
    catch { return null; }
  })();
  const ontBody = parsedTemplate?.Ontology ?? {};
  const liftTypes = (xs: unknown): Array<Record<string, unknown>> =>
    Array.isArray(xs)
      ? xs.map((x) => {
          const o = (x ?? {}) as Record<string, unknown>;
          return o.label || o.name || o.id ? o : { ...o, label: o.typeName };
        })
      : [];
  const nodeTypes = liftTypes(
    (ontBody as Record<string, unknown>).NodeTypeDefs ?? (detail as Record<string, unknown> | null)?.nodeTypes,
  );
  const edgeTypes = liftTypes(
    (ontBody as Record<string, unknown>).EdgeTypeDefs ?? (detail as Record<string, unknown> | null)?.edgeTypes,
  );

  const MAX_BYTES = 5 * 1024 * 1024;

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (f.size > MAX_BYTES) {
      setNote(`File is ${(f.size / 1024 / 1024).toFixed(1)} MB — Context accepts up to 5 MB.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      // TTL accepts both @prefix/@base and the TTL 1.1 "PREFIX"/"BASE" (no @)
      // shortcut, case-insensitive. Match any of them on a line start.
      if (!/^\s*(?:@prefix|@base|prefix|base)\b/im.test(text)) {
        setNote('That file does not look like Turtle (TTL): no @prefix / @base (or PREFIX / BASE) directive found.');
        return;
      }
      setContent(text);
      setNote(null);
    };
    reader.readAsText(f);
  };

  const submit = async () => {
    if (!content.trim()) return;
    setSaving(true);
    setNote(null);
    try {
      await knowledgeApi.uploadContextOntology(reg.registration_id, { ttl_content: content, name, replace });
      setNote(`Uploaded ontology "${name}".`);
    } catch (e) {
      if (!handleConsoleFallback(e, 'Uploading custom ontologies')) {
        setNote(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <h3 className="text-sm font-semibold text-slate-700">Active ontology</h3>
        <p className="text-sm text-slate-600">
          Built-in: <strong>{(reg.config.ontology as string) || 'Data'}</strong>
          {reg.config.custom_ontology_name ? (
            <> · Custom overlay: <strong>{String(reg.config.custom_ontology_name)}</strong></>
          ) : null}
        </p>
        {detailErr && (
          <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            {detailErr}
          </div>
        )}
        {detail && (
          <div className="grid grid-cols-2 gap-3 pt-2">
            {/* `length || String(fallback)` yielded `number | string` against a `string`
                prop. The `||` semantics are PRESERVED - a zero-length list falls back to
                the registered count - rather than "fixed" into `??`, which would show 0
                where the author meant to show the registry's figure. */}
            <KPI label="Node types" value={String(nodeTypes.length || (detail.nodeTypesCount ?? 0))} tone="emerald" />
            <KPI label="Edge types" value={String(edgeTypes.length || (detail.edgeTypesCount ?? 0))} tone="teal" />
          </div>
        )}
        {detail && typeof detail.description === 'string' && (
          <p className="text-xs text-slate-500">{detail.description as string}</p>
        )}
      </div>

      {detail && nodeTypes.length > 0 && (() => {
        // Ontology schema graph: node types as nodes, edges derived from each
        // EdgeTypeDef's ``endpoints: [{source, target}]`` pairs. Same shared
        // InteractiveGraph used by the Graph Explorer, so drag/pan/zoom work
        // identically.
        const gNodes: GraphNode[] = nodeTypes.map(n => {
          const name = String(n.typeName ?? n.label ?? n.name ?? n.id ?? '');
          return { id: name, type: name, label: shortType(name) };
        });
        const gEdges: GraphEdge[] = [];
        for (const et of edgeTypes) {
          const etName = String(et.typeName ?? et.label ?? et.name ?? '');
          const endpoints = Array.isArray(et.endpoints) ? (et.endpoints as Array<Record<string, string>>) : [];
          for (const ep of endpoints) {
            const src = String(ep.source ?? '');
            const tgt = String(ep.target ?? '');
            if (!src || !tgt) continue;
            gEdges.push({ from: src, to: tgt, type: etName });
          }
        }
        return (
          <div className="bg-white rounded-xl border border-slate-200 p-6">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-700">
                Ontology schema
                <span className="ml-2 text-xs font-normal text-slate-400">
                  {gNodes.length} types · {gEdges.length} relationships
                </span>
              </h3>
              {ontSelected && (
                <button onClick={() => setOntSelected(null)} className="text-xs text-slate-500 hover:text-slate-700">
                  Clear selection
                </button>
              )}
            </div>
            <div className="flex gap-4 flex-wrap">
              <div className="flex-1 min-w-[320px]">
                <InteractiveGraph
                  nodes={gNodes}
                  edges={gEdges}
                  selected={ontSelected}
                  onSelect={setOntSelected}
                />
              </div>
              <div className="w-full md:w-60 shrink-0 space-y-2">
                {ontSelected ? (() => {
                  const sel = nodeTypes.find(n => String(n.typeName ?? n.label ?? n.name ?? n.id ?? '') === ontSelected);
                  const schema = sel ? ontologyParseSchema(sel.schema) : null;
                  const required: string[] = Array.isArray(schema?.required) ? (schema?.required as string[]) : [];
                  const vendors: string[] = Array.isArray(schema?.properties?.vendor?.enum)
                    ? (schema?.properties?.vendor?.enum as string[]) : [];
                  const related = gEdges.filter(e => e.from === ontSelected || e.to === ontSelected);
                  return (
                    <>
                      <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Selected</h4>
                      <p className="text-sm font-medium text-slate-800 break-words">{shortType(ontSelected)}</p>
                      <p className="text-[11px] font-mono text-slate-400 break-all">{ontSelected}</p>
                      {required.length > 0 && (
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-slate-400 mt-2 mb-1">Required</p>
                          <div className="flex flex-wrap gap-1">
                            {required.map(k => (
                              <span key={k} className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-50 text-emerald-700 font-mono border border-emerald-100">{k}</span>
                            ))}
                          </div>
                        </div>
                      )}
                      {vendors.length > 0 && (
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-slate-400 mt-2 mb-1">Vendors</p>
                          <div className="flex flex-wrap gap-1">
                            {vendors.map(v => (
                              <span key={v} className="px-1.5 py-0.5 text-[10px] rounded bg-slate-100 text-slate-700 font-mono">{v}</span>
                            ))}
                          </div>
                        </div>
                      )}
                      {related.length > 0 && (
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-slate-400 mt-2 mb-1">Relationships</p>
                          <div className="space-y-1 max-h-48 overflow-y-auto">
                            {related.map((e, i) => (
                              <div key={i} className="text-[11px] font-mono text-slate-600">
                                {e.from === ontSelected ? (
                                  <>→ {shortType(e.to)} <span className="text-slate-400">({shortType(e.type || '')})</span></>
                                ) : (
                                  <>← {shortType(e.from)} <span className="text-slate-400">({shortType(e.type || '')})</span></>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  );
                })() : (
                  <>
                    <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Legend</h4>
                    <p className="text-[11px] text-slate-500">Click a node to see its required properties, vendors, and relationships.</p>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      <details className="bg-white rounded-xl border border-slate-200 p-6">
        <summary className="text-sm font-semibold text-slate-700 cursor-pointer select-none">
          Node & edge type details (table view)
        </summary>
        <div className="mt-4">

      {detail && nodeTypes.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-6">
          <h3 className="text-sm font-semibold text-slate-700 mb-3">Node types ({nodeTypes.length})</h3>
          <table className="w-full text-xs">
            <thead className="text-slate-500">
              <tr className="border-b border-slate-100">
                <th className="text-left py-1 pr-3 font-semibold">Type</th>
                <th className="text-left py-1 pr-3 font-semibold">Required props</th>
                <th className="text-left py-1 font-semibold">Vendors</th>
              </tr>
            </thead>
            <tbody>
              {nodeTypes.map((n, i) => {
                const typeName = String(n.typeName ?? n.label ?? n.name ?? n.id ?? '');
                const schema = ontologyParseSchema(n.schema);
                const required: string[] = Array.isArray(schema?.required) ? (schema.required as string[]) : [];
                const vendors: string[] = Array.isArray(schema?.properties?.vendor?.enum)
                  ? (schema.properties.vendor.enum as string[])
                  : [];
                return (
                  <tr key={i} className="border-b border-slate-50 align-top">
                    <td className="py-1.5 pr-3 font-mono text-emerald-800">{typeName.split('::').slice(-1)[0]}</td>
                    <td className="py-1.5 pr-3">
                      <div className="flex flex-wrap gap-1">
                        {required.length > 0 ? required.map(k => (
                          <span key={k} className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-50 text-emerald-700 font-mono border border-emerald-100">
                            {k}
                          </span>
                        )) : <span className="text-slate-300">—</span>}
                      </div>
                    </td>
                    <td className="py-1.5">
                      <div className="flex flex-wrap gap-1">
                        {vendors.map(v => (
                          <span key={v} className="px-1.5 py-0.5 text-[10px] rounded bg-slate-100 text-slate-700 font-mono">
                            {v}
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {detail && edgeTypes.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-6">
          <h3 className="text-sm font-semibold text-slate-700 mb-3">Edge types ({edgeTypes.length})</h3>
          <table className="w-full text-xs">
            <thead className="text-slate-500">
              <tr className="border-b border-slate-100">
                <th className="text-left py-1 pr-3 font-semibold">Type</th>
                <th className="text-left py-1 pr-3 font-semibold">Source → Target</th>
                <th className="text-left py-1 font-semibold">Cardinality</th>
              </tr>
            </thead>
            <tbody>
              {edgeTypes.map((n, i) => {
                const typeName = String(n.typeName ?? n.label ?? n.name ?? n.id ?? '');
                const endpoints = Array.isArray(n.endpoints) ? (n.endpoints as Array<Record<string, string>>) : [];
                const card = String(n.cardinality ?? '');
                return (
                  <tr key={i} className="border-b border-slate-50 align-top">
                    <td className="py-1.5 pr-3 font-mono text-teal-800">{typeName.split('::').slice(-1)[0]}</td>
                    <td className="py-1.5 pr-3 font-mono text-slate-600 text-[11px]">
                      {endpoints.length > 0 ? endpoints.map((ep, j) => (
                        <div key={j}>
                          {String(ep.source ?? '').split('::').slice(-1)[0]}
                          <span className="text-slate-400 mx-1">→</span>
                          {String(ep.target ?? '').split('::').slice(-1)[0]}
                        </div>
                      )) : <span className="text-slate-400">—</span>}
                    </td>
                    <td className="py-1.5 text-slate-600">{card}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

        </div>
      </details>

      {canAdmin ? (
        <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
          <h3 className="text-sm font-semibold text-slate-700">Upload custom ontology (TTL)</h3>
          <p className="text-xs text-slate-500">Max 5 MB, ≤ 60 node types / 120 edge types. Must declare at least one <code>@prefix</code> or <code>@base</code>.</p>
          <label className="text-xs text-slate-600 block">
            Ontology name
            <input value={name} onChange={e => setName(e.target.value)} className="mt-1 w-full px-3 py-2 border border-slate-200 rounded-lg text-sm font-mono" />
          </label>
          <input type="file" accept=".ttl,text/turtle,text/plain" onChange={onFile} className="text-xs" />
          <textarea
            value={content}
            onChange={e => setContent(e.target.value)}
            rows={10}
            placeholder="Or paste TTL here…"
            className="w-full px-3 py-2 border border-slate-200 rounded-lg text-xs font-mono"
          />
          <label className="flex items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} />
            Replace existing custom overlay (destructive)
          </label>
          {note && <p className="text-xs text-amber-700">{note}</p>}
          <div className="flex justify-end">
            <button
              disabled={saving || !content.trim()}
              onClick={submit}
              className="px-3 py-2 bg-emerald-600 text-white text-sm rounded-lg hover:bg-emerald-700 disabled:bg-slate-300"
            >
              {saving ? 'Uploading…' : 'Upload'}
            </button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-slate-400">Only admins can upload a custom ontology.</p>
      )}
    </div>
  );
}

function TracesTab({ reg }: { reg: KnowledgeRegistration }) {
  const feedbackOn = (reg.config.agentic_retrieval_feedback as boolean) !== false;
  const [kind, setKind] = useState<string>('');
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [live, setLive] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  const [consoleUrl, setConsoleUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await knowledgeApi.listContextTraces(reg.registration_id, { kind: kind || undefined, max_items: 50 });
      setRows(r.traces);
      setLive(r.live);
      setNote(r.note || null);
      // Backend V1 returns a console_url when the trace feed is console-only.
      setConsoleUrl((r as unknown as { console_url?: string }).console_url || null);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
      setLive(false);
    } finally {
      setLoading(false);
    }
  }, [reg.registration_id, kind]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-700">Trace feed</h3>
            <p className="text-xs text-slate-500">Agentic-retrieval feedback is <strong>{feedbackOn ? 'ON' : 'OFF'}</strong>. Traces stay in-account.</p>
          </div>
          <div className="flex items-center gap-2">
            <select value={kind} onChange={e => setKind(e.target.value)} className="px-2 py-1 border border-slate-200 rounded-md text-xs">
              <option value="">All kinds</option>
              <option value="INGESTION">Ingestion</option>
              <option value="QUERY">Query</option>
              <option value="CURATION">Curation</option>
              <option value="AUDIT">Audit</option>
            </select>
            <button onClick={load} className="text-xs text-emerald-700 hover:underline">Refresh</button>
          </div>
        </div>
        {!live && note && (
          <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800 flex items-start justify-between gap-3">
            <span>{note}</span>
            {consoleUrl && (
              <a
                href={consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-amber-900 underline whitespace-nowrap"
              >
                Open in AWS Console →
              </a>
            )}
          </div>
        )}
        {loading ? (
          <p className="text-xs text-slate-400">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-xs text-slate-500">No events recorded yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500">
              <tr>
                <th className="text-left py-1">When</th>
                <th className="text-left py-1">Kind</th>
                <th className="text-left py-1">Origin</th>
                <th className="text-left py-1">Detail</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={String(r.eventId ?? r.id ?? i)} className="border-t border-slate-100 align-top">
                  <td className="py-1 text-xs font-mono">{String(r.timestamp ?? r.createdAt ?? '')}</td>
                  <td className="py-1 text-xs">{String(r.eventType ?? r.kind ?? '')}</td>
                  <td className="py-1 text-xs">{String(r.origin ?? '')}</td>
                  <td className="py-1 text-xs text-slate-600 max-w-md truncate" title={JSON.stringify(r)}>
                    {String(r.summary ?? r.detail ?? JSON.stringify(r).slice(0, 120))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Settings tab
// ============================================================================
function SettingsTab({ reg, canWrite, onChanged, onDeleted }: {
  reg: KnowledgeRegistration;
  canWrite: boolean;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(reg.name);
  const [description, setDescription] = useState(reg.description);
  const [feedbackOn, setFeedbackOn] = useState((reg.config.agentic_retrieval_feedback as boolean) !== false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [forceDelete, setForceDelete] = useState(false);
  const [doubleConfirm, setDoubleConfirm] = useState('');

  const dirty = name !== reg.name || description !== reg.description || feedbackOn !== ((reg.config.agentic_retrieval_feedback as boolean) !== false);

  const save = async () => {
    setSaving(true);
    try {
      await knowledgeApi.updateContextSettings(reg.registration_id, {
        name: name !== reg.name ? name : undefined,
        description: description !== reg.description ? description : undefined,
        agentic_retrieval_feedback: feedbackOn !== ((reg.config.agentic_retrieval_feedback as boolean) !== false) ? feedbackOn : undefined,
      });
      onChanged();
    } finally { setSaving(false); }
  };

  const del = async () => {
    if (doubleConfirm !== reg.name) return;
    setDeleting(true);
    try {
      await knowledgeApi.delete(reg.registration_id);
      onDeleted();
    } finally { setDeleting(false); }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
        <h3 className="text-sm font-semibold text-slate-700">Edit metadata</h3>
        <div>
          <label className="text-xs text-slate-500 block mb-1">Name</label>
          <input value={name} onChange={e => setName(e.target.value)} disabled={!canWrite} className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm disabled:opacity-60" />
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1">Description</label>
          <textarea value={description} onChange={e => setDescription(e.target.value)} disabled={!canWrite} rows={2} className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm resize-none disabled:opacity-60" />
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={feedbackOn} onChange={e => setFeedbackOn(e.target.checked)} disabled={!canWrite} className="rounded border-slate-300" />
          Collect agentic-retrieval traces for curation improvement
        </label>
        {canWrite && (
          <div className="flex justify-end">
            <button onClick={save} disabled={!dirty || saving} className="px-4 py-2 bg-emerald-600 text-white text-sm rounded-lg disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )}
      </div>

      {canWrite && (
        <div className="bg-white rounded-xl border border-red-200 p-5 space-y-3">
          <h3 className="text-sm font-semibold text-red-700">Danger zone</h3>
          <p className="text-sm text-slate-600">
            Deleting removes the Context graph, its connections, and the IAM roles AVA created for it. Underlying Data Lakes and Knowledge Bases are not affected.
          </p>
          <label className="flex items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" checked={forceDelete} onChange={e => setForceDelete(e.target.checked)} className="rounded border-slate-300" />
            Force delete even if pending change sets exist
          </label>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Type the graph name to confirm</label>
            <input value={doubleConfirm} onChange={e => setDoubleConfirm(e.target.value)} placeholder={reg.name} className="w-full px-3 py-2 border border-red-200 rounded-lg text-sm" />
          </div>
          <div className="flex justify-end">
            <button onClick={del} disabled={doubleConfirm !== reg.name || deleting} className="px-4 py-2 bg-red-600 text-white text-sm rounded-lg disabled:opacity-50">
              {deleting ? 'Deleting…' : 'Delete graph'}
            </button>
          </div>
          {!forceDelete && <p className="text-[11px] text-slate-400">Pending-change-sets guard is on. Approve/reject them in the Curation tab, or check the force-delete box above.</p>}
        </div>
      )}
    </div>
  );
}
