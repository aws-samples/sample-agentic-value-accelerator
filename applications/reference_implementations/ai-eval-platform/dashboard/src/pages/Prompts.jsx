// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { api } from '../utils/api'

/**
 * Prompt Management page.
 *
 * - Browse all prompts and their versions
 * - Create new prompts or new versions of existing ones
 * - Test any prompt version against a model (live Bedrock call)
 * - See response, token usage, and latency
 */

const MODELS = [
  'us.amazon.nova-pro-v1:0',
  'us.amazon.nova-lite-v1:0',
  'us.amazon.nova-micro-v1:0',
  'us.amazon.nova-2-lite-v1:0',
  'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  'global.anthropic.claude-opus-4-7',
  'global.anthropic.claude-sonnet-4-6',
  'us.meta.llama4-maverick-17b-instruct-v1:0',
  'us.meta.llama4-scout-17b-instruct-v1:0',
  'us.meta.llama3-3-70b-instruct-v1:0',
  'mistral.mistral-large-2407-v1:0',
  'us.mistral.pixtral-large-2502-v1:0',
  'us.deepseek.r1-v1:0',
  'deepseek.v3.2',
  'moonshotai.kimi-k2.5',
]

export default function Prompts() {
  const [prompts, setPrompts] = useState([])
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState(null)       // { name, version, prompt, config, labels }
  const [showCreate, setShowCreate] = useState(false)

  const load = () => {
    setLoading(true)
    api.listPrompts()
      .then(data => {
        // Langfuse returns { data: [...], meta: {...} }
        const list = data?.data || data || []
        setPrompts(list)
      })
      .catch(() => setPrompts([]))
      .finally(() => setLoading(false))
  }

  useEffect(() => { load() }, [])

  if (loading) return <div className="empty-state"><h3>Loading prompts...</h3></div>

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title" style={{ marginBottom: 4 }}>Prompt Management</h1>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
            Create, version, and test prompts. Stored in Langfuse — the eval runner pulls the "production" label at runtime.
          </p>
        </div>
        <button onClick={() => setShowCreate(true)} style={BTN}>+ New Prompt</button>
      </div>

      {showCreate && <CreatePrompt onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); load() }} />}

      {prompts.length === 0 ? (
        <div className="empty-state">
          <h3>No prompts yet</h3>
          <p style={{ color: 'var(--text-muted)' }}>Click "+ New Prompt" to create your first one.</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {prompts.map(p => (
            <PromptCard key={p.name} summary={p} onSelect={setSelected} />
          ))}
        </div>
      )}

      {selected && (
        <TestPanel
          prompt={selected}
          onClose={() => setSelected(null)}
          onNewVersion={() => { setSelected(null); load() }}
        />
      )}
    </div>
  )
}

// ─── Prompt Card (one per prompt name) ───

function PromptCard({ summary, onSelect }) {
  const [expanded, setExpanded] = useState(false)
  const [versions, setVersions] = useState([])   // fetched on expand
  const [loadingVersions, setLoadingVersions] = useState(false)
  const [history, setHistory] = useState([])
  const [loadingHistory, setLoadingHistory] = useState(false)

  const { name, labels = [], lastConfig = {}, lastUpdatedAt } = summary
  const versionNums = summary.versions || []
  const prodLabel = labels.includes('production')

  const expand = () => {
    if (!expanded && versions.length === 0) {
      // Fetch each version's detail
      setLoadingVersions(true)
      Promise.all(
        versionNums.map(v => api.getPrompt(name, { version: v }).catch(() => null))
      ).then(results => {
        setVersions(results.filter(Boolean).sort((a, b) => b.version - a.version))
      }).finally(() => setLoadingVersions(false))

      // Also fetch test history
      setLoadingHistory(true)
      api.getPromptHistory(name, 5)
        .then(data => setHistory(data?.tests || []))
        .catch(() => setHistory([]))
        .finally(() => setLoadingHistory(false))
    }
    setExpanded(!expanded)
  }

  const handleTestLatest = (e) => {
    e.stopPropagation()
    // Fetch latest and open test panel
    api.getPrompt(name).then(data => onSelect(data)).catch(() => {})
  }

  return (
    <div className="card" style={{ padding: 0, borderLeft: '2px solid #2a3555' }}>
      <div onClick={expand} style={{ padding: '14px 18px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>{name}</div>
          <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
            {versionNums.length} version{versionNums.length > 1 ? 's' : ''}
            {prodLabel && <span style={{ marginLeft: 8, color: '#10b981', fontWeight: 600 }}>production</span>}
            {lastConfig.model && <span style={{ marginLeft: 8, color: '#94a3b8' }}>· {lastConfig.model}</span>}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <button onClick={handleTestLatest} style={BTN_SM}>Test latest</button>
          <span style={{ color: '#64748b', fontSize: 12 }}>{expanded ? '▾' : '▸'}</span>
        </div>
      </div>

      {expanded && (
        <div style={{ borderTop: '1px solid #1e293b', padding: '10px 18px' }}>
          {loadingVersions ? (
            <div style={{ fontSize: 12, color: '#64748b' }}>Loading versions...</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr>
                  <th style={TH}>Version</th>
                  <th style={TH}>Labels</th>
                  <th style={TH}>Model</th>
                  <th style={TH}>Prompt (preview)</th>
                  <th style={TH}>Created</th>
                  <th style={TH}></th>
                </tr>
              </thead>
              <tbody>
                {versions.map(v => {
                  const promptPreview = typeof v.prompt === 'string' ? v.prompt.slice(0, 80) : JSON.stringify(v.prompt).slice(0, 80)
                  return (
                    <tr key={v.version} style={{ borderBottom: '1px solid #1e293b' }}>
                      <td style={TD}><code style={{ fontWeight: 700 }}>v{v.version}</code></td>
                      <td style={TD}>
                        {(v.labels || []).map(l => (
                          <span key={l} style={{ padding: '1px 6px', borderRadius: 3, fontSize: 10, fontWeight: 600, background: l === 'production' ? 'rgba(16,185,129,0.1)' : 'rgba(255,255,255,0.04)', color: l === 'production' ? '#10b981' : '#94a3b8', border: '1px solid ' + (l === 'production' ? 'rgba(16,185,129,0.3)' : '#2a3555'), marginRight: 4 }}>{l}</span>
                        ))}
                      </td>
                      <td style={TD}><code style={{ color: '#94a3b8', fontSize: 10 }}>{v.config?.model || '—'}</code></td>
                      <td style={TD}><span style={{ color: '#94a3b8', fontSize: 11 }}>{promptPreview}...</span></td>
                      <td style={TD}>{v.createdAt ? new Date(v.createdAt).toLocaleDateString() : '—'}</td>
                      <td style={{ ...TD, textAlign: 'right' }}>
                        <button onClick={() => onSelect(v)} style={BTN_SM}>Test</button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}

          {/* Test History — shown inline when expanded */}
          {loadingHistory ? (
            <div style={{ fontSize: 11, color: '#64748b', marginTop: 10 }}>Loading test history...</div>
          ) : history.length > 0 ? (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>Recent Tests</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {history.map((h, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 8px', background: 'rgba(0,0,0,0.2)', borderRadius: 4, fontSize: 11 }}>
                    <span style={{ color: '#64748b', minWidth: 80 }}>{h.timestamp ? new Date(h.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}</span>
                    <code style={{ color: '#94a3b8', minWidth: 30 }}>v{h.prompt_version}</code>
                    <span style={{ color: '#cbd5e1', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>"{h.query}"</span>
                    <span style={{ color: '#64748b', fontFamily: 'monospace', minWidth: 50 }}>{h.latency_ms ? `${h.latency_ms}ms` : ''}</span>
                    <span style={{ color: '#94a3b8', fontFamily: 'monospace', fontSize: 10, minWidth: 60 }}>{h.model?.split(':')[0]?.split('.').pop()}</span>
                    {h.langfuse_url && (
                      <a href={h.langfuse_url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 9, color: '#cbd5e1', textDecoration: 'none', border: '1px solid #2a3555', padding: '1px 5px', borderRadius: 3 }}>Langfuse ↗</a>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div style={{ marginTop: 10, fontSize: 11, color: '#475569', fontStyle: 'italic' }}>No tests run yet for this prompt.</div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Create Prompt ───

function CreatePrompt({ onClose, onCreated }) {
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [model, setModel] = useState('us.amazon.nova-pro-v1:0')
  const [temperature, setTemperature] = useState('0.3')
  const [labels, setLabels] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  const handleSave = async () => {
    if (!name.trim() || !prompt.trim()) { setError('Name and prompt are required'); return }
    setSaving(true)
    setError(null)
    try {
      await api.createPrompt({
        name: name.trim(),
        prompt: prompt.trim(),
        config: { model, temperature: parseFloat(temperature) },
        labels: labels ? labels.split(',').map(l => l.trim()).filter(Boolean) : [],
      })
      onCreated()
    } catch (e) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="card" style={{ padding: 18, marginBottom: 16, border: '1px solid #2a3555' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <h3 style={{ margin: 0, fontSize: 15, color: 'var(--text-primary)' }}>Create / New Version</h3>
        <button onClick={onClose} style={BTN_SM}>Cancel ×</button>
      </div>
      <p style={{ fontSize: 11, color: '#64748b', margin: '0 0 12px' }}>
        If the name already exists, this creates the next version. Use {'{{variables}}'} for template placeholders.
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 }}>
        <div>
          <label style={LABEL}>Prompt Name</label>
          <input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. fsi-trade-ops-agent" style={INPUT} />
        </div>
        <div>
          <label style={LABEL}>Labels (comma-separated)</label>
          <input value={labels} onChange={e => setLabels(e.target.value)} placeholder="production, staging" style={INPUT} />
        </div>
      </div>

      <div style={{ marginBottom: 10 }}>
        <label style={LABEL}>Prompt Text</label>
        <textarea value={prompt} onChange={e => setPrompt(e.target.value)} rows={6} placeholder="You are a trade operations assistant. Help with {{query}}..." style={{ ...INPUT, resize: 'vertical', fontFamily: 'monospace', fontSize: 12 }} />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
        <div>
          <label style={LABEL}>Default Model</label>
          <select value={model} onChange={e => setModel(e.target.value)} style={INPUT}>
            {MODELS.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
        <div>
          <label style={LABEL}>Temperature</label>
          <input type="number" step="0.1" min="0" max="1" value={temperature} onChange={e => setTemperature(e.target.value)} style={INPUT} />
        </div>
      </div>

      {error && <div style={{ fontSize: 12, color: '#ef4444', marginBottom: 8 }}>{error}</div>}

      <button onClick={handleSave} disabled={saving} style={{ ...BTN, opacity: saving ? 0.5 : 1 }}>
        {saving ? 'Saving...' : 'Save Prompt'}
      </button>
    </div>
  )
}

// ─── Test Panel (modal-like overlay at the bottom) ───

function TestPanel({ prompt, onClose, onNewVersion }) {
  const [query, setQuery] = useState('')
  const [model, setModel] = useState(prompt.config?.model || 'us.amazon.nova-pro-v1:0')
  const [result, setResult] = useState(null)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState(null)
  const [history, setHistory] = useState([])
  const [loadingHistory, setLoadingHistory] = useState(false)

  // Load test history on mount
  useEffect(() => {
    setLoadingHistory(true)
    api.getPromptHistory(prompt.name, 5)
      .then(data => setHistory(data?.tests || []))
      .catch(() => setHistory([]))
      .finally(() => setLoadingHistory(false))
  }, [prompt.name])

  const handleTest = async () => {
    setTesting(true)
    setError(null)
    setResult(null)
    try {
      const resp = await api.testPrompt(prompt.name, {
        version: prompt.version,
        model,
        query: query || 'Hello, respond based on your system instructions.',
      })
      setResult(resp)
      // Refresh history after test
      api.getPromptHistory(prompt.name, 5)
        .then(data => setHistory(data?.tests || []))
        .catch(() => {})
    } catch (e) {
      setError(e.message)
    } finally {
      setTesting(false)
    }
  }

  return (
    <div style={{ position: 'fixed', bottom: 0, left: 240, right: 0, maxHeight: '65vh', background: '#0f1525', borderTop: '1px solid #2a3555', padding: '16px 24px', overflow: 'auto', zIndex: 200 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <div>
          <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>{prompt.name}</span>
          <span style={{ marginLeft: 8, fontSize: 11, color: '#64748b' }}>v{prompt.version}</span>
          {(prompt.labels || []).map(l => (
            <span key={l} style={{ marginLeft: 6, padding: '1px 6px', borderRadius: 3, fontSize: 9, fontWeight: 600, background: l === 'production' ? 'rgba(16,185,129,0.1)' : 'rgba(255,255,255,0.04)', color: l === 'production' ? '#10b981' : '#94a3b8', border: '1px solid ' + (l === 'production' ? 'rgba(16,185,129,0.3)' : '#2a3555') }}>{l}</span>
          ))}
        </div>
        <button onClick={onClose} style={BTN_SM}>Close ×</button>
      </div>

      {/* Show prompt content */}
      <div style={{ marginBottom: 10 }}>
        <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: 3 }}>Prompt Content</div>
        <pre style={{ background: 'rgba(0,0,0,0.3)', border: '1px solid #1e293b', borderRadius: 6, padding: '8px 12px', fontFamily: 'monospace', fontSize: 11, color: '#cbd5e1', whiteSpace: 'pre-wrap', maxHeight: 120, overflow: 'auto', margin: 0 }}>
          {typeof prompt.prompt === 'string' ? prompt.prompt : JSON.stringify(prompt.prompt, null, 2)}
        </pre>
      </div>

      {/* Test controls */}
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', marginBottom: 10, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 300px' }}>
          <label style={LABEL}>User Query (test input)</label>
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder="What is T+1 settlement?" style={INPUT} />
        </div>
        <div style={{ flex: '0 0 200px' }}>
          <label style={LABEL}>Model</label>
          <select value={model} onChange={e => setModel(e.target.value)} style={INPUT}>
            {MODELS.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
        <button onClick={handleTest} disabled={testing} style={{ ...BTN, opacity: testing ? 0.5 : 1, flexShrink: 0 }}>
          {testing ? 'Running...' : '▶ Test'}
        </button>
      </div>

      {error && <div style={{ fontSize: 12, color: '#ef4444', marginBottom: 8 }}>Error: {error}</div>}

      {result && (
        <div style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid #1e293b', borderRadius: 6, padding: 12, marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 16, marginBottom: 8, fontSize: 11, color: '#64748b', flexWrap: 'wrap', alignItems: 'center' }}>
            <span>Model: <code style={{ color: '#cbd5e1' }}>{result.model}</code></span>
            <span>Latency: <code style={{ color: '#cbd5e1' }}>{result.latency_ms}ms</code></span>
            <span>Input: <code style={{ color: '#cbd5e1' }}>{result.usage?.input_tokens} tok</code></span>
            <span>Output: <code style={{ color: '#cbd5e1' }}>{result.usage?.output_tokens} tok</code></span>
            {result.langfuse_trace_url && (
              <a href={result.langfuse_trace_url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 10, fontWeight: 600, padding: '2px 8px', borderRadius: 4, border: '1px solid #2a3555', color: '#cbd5e1', textDecoration: 'none' }}>
                View in Langfuse ↗
              </a>
            )}
          </div>
          <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: 3 }}>Response</div>
          <pre style={{ background: 'rgba(0,0,0,0.3)', border: '1px solid #1e293b', borderRadius: 6, padding: '8px 12px', fontFamily: 'monospace', fontSize: 12, color: '#f1f5f9', whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto', margin: 0 }}>
            {result.response}
          </pre>
        </div>
      )}

      {/* Test History */}
      {history.length > 0 && (
        <div>
          <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: 6 }}>Recent Tests</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {history.map((h, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 8px', background: 'rgba(0,0,0,0.2)', borderRadius: 4, fontSize: 11 }}>
                <span style={{ color: '#64748b', minWidth: 60 }}>{h.timestamp ? new Date(h.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}</span>
                <code style={{ color: '#94a3b8', minWidth: 50 }}>v{h.prompt_version}</code>
                <span style={{ color: '#cbd5e1', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>"{h.query}"</span>
                <span style={{ color: '#64748b', fontFamily: 'monospace', minWidth: 50 }}>{h.latency_ms ? `${h.latency_ms}ms` : ''}</span>
                <span style={{ color: '#94a3b8', fontFamily: 'monospace', fontSize: 10 }}>{h.model?.split(':')[0]?.split('.').pop()}</span>
                {h.langfuse_url && (
                  <a href={h.langfuse_url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 9, color: '#64748b', textDecoration: 'none' }}>↗</a>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {loadingHistory && <div style={{ fontSize: 11, color: '#64748b' }}>Loading history...</div>}
    </div>
  )
}

// ─── Styles ───

const BTN = {
  padding: '7px 14px', fontSize: 12, fontWeight: 600, borderRadius: 6,
  background: 'rgba(255,255,255,0.04)', color: '#cbd5e1',
  border: '1px solid #2a3555', cursor: 'pointer',
}
const BTN_SM = {
  padding: '4px 10px', fontSize: 11, fontWeight: 600, borderRadius: 4,
  background: 'transparent', color: '#94a3b8',
  border: '1px solid #2a3555', cursor: 'pointer',
}
const LABEL = { display: 'block', fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 3 }
const INPUT = { width: '100%', padding: '7px 10px', fontSize: 12, background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid #2a3555', borderRadius: 6, outline: 'none' }
const TH = { textAlign: 'left', padding: '6px 8px', fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', borderBottom: '1px solid #1e293b' }
const TD = { padding: '8px', color: '#cbd5e1' }
