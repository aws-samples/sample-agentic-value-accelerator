// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { api } from '../utils/api'

export default function Agents() {
  const [agents, setAgents] = useState([])
  const [loading, setLoading] = useState(true)
  const [showCreate, setShowCreate] = useState(false)

  const load = () => {
    setLoading(true)
    api.listAgents().then(setAgents).catch(() => setAgents([])).finally(() => setLoading(false))
  }
  useEffect(() => { load() }, [])

  if (loading) return <div className="empty-state"><h3>Loading agents...</h3></div>

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title" style={{ marginBottom: 4 }}>Eval Agents</h1>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
            Agents configured for evaluation. Select these when running the pipeline.
          </p>
        </div>
        <button onClick={() => setShowCreate(true)} style={BTN}>+ Register Agent</button>
      </div>

      {showCreate && <CreateAgent onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); load() }} />}

      {agents.length === 0 ? (
        <div className="empty-state"><h3>No agents registered</h3></div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {agents.map(a => <AgentCard key={a.agent_id} agent={a} />)}
        </div>
      )}
    </div>
  )
}

function AgentCard({ agent }) {
  const [expanded, setExpanded] = useState(false)
  const typeColors = { 'single-agent': '#94a3b8', 'multi-agent': '#94a3b8', 'mcp-tool-server': '#94a3b8' }

  return (
    <div className="card" style={{ padding: 0, borderLeft: '2px solid #2a3555' }}>
      <div onClick={() => setExpanded(!expanded)} style={{ padding: '14px 18px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>{agent.name}</span>
            <span style={{ padding: '2px 7px', borderRadius: 4, fontSize: 10, fontWeight: 600, color: typeColors[agent.type] || '#94a3b8', border: '1px solid #2a3555' }}>{agent.type}</span>
          </div>
          <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>{agent.description}</div>
        </div>
        <span style={{ color: '#64748b', fontSize: 12 }}>{expanded ? '▾' : '▸'}</span>
      </div>

      {expanded && (
        <div style={{ borderTop: '1px solid #1e293b', padding: '12px 18px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, fontSize: 12 }}>
            <div>
              <div style={FIELD_LABEL}>Agent ID</div>
              <code style={FIELD_VALUE}>{agent.agent_id}</code>
            </div>
            <div>
              <div style={FIELD_LABEL}>ARN</div>
              <code style={{ ...FIELD_VALUE, fontSize: 10, wordBreak: 'break-all' }}>{agent.arn || '—'}</code>
            </div>
            <div>
              <div style={FIELD_LABEL}>System Prompt</div>
              <code style={FIELD_VALUE}>{agent.system_prompt_name || '—'}</code>
            </div>
            <div>
              <div style={FIELD_LABEL}>Type</div>
              <code style={FIELD_VALUE}>{agent.type}</code>
            </div>
          </div>

          {agent.tools && agent.tools.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <div style={FIELD_LABEL}>Tools</div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {agent.tools.map((t, i) => (
                  <span key={i} style={{ padding: '2px 7px', borderRadius: 4, fontSize: 10, fontFamily: 'monospace', background: 'rgba(255,255,255,0.03)', color: '#cbd5e1', border: '1px solid #2a3555' }}>{t}</span>
                ))}
              </div>
            </div>
          )}

          {agent.sub_agents && agent.sub_agents.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <div style={FIELD_LABEL}>Sub-Agents</div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {agent.sub_agents.map((s, i) => (
                  <span key={i} style={{ padding: '2px 7px', borderRadius: 4, fontSize: 10, fontFamily: 'monospace', background: 'rgba(255,255,255,0.03)', color: '#cbd5e1', border: '1px solid #2a3555' }}>{s}</span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function CreateAgent({ onClose, onCreated }) {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [arn, setArn] = useState('')
  const [type, setType] = useState('single-agent')
  const [description, setDescription] = useState('')
  const [tools, setTools] = useState('')
  const [promptName, setPromptName] = useState('')
  const [subAgents, setSubAgents] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  const handleSave = async () => {
    if (!id.trim()) { setError('Agent ID is required'); return }
    setSaving(true); setError(null)
    try {
      await api.createAgent({
        agent_id: id.trim(), name: name.trim() || id.trim(), arn: arn.trim(), type,
        description, system_prompt_name: promptName.trim(),
        tools: tools ? tools.split(',').map(t => t.trim()).filter(Boolean) : [],
        sub_agents: subAgents ? subAgents.split(',').map(s => s.trim()).filter(Boolean) : [],
      })
      onCreated()
    } catch (e) { setError(e.message) } finally { setSaving(false) }
  }

  return (
    <div className="card" style={{ padding: 18, marginBottom: 16, border: '1px solid #2a3555' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
        <h3 style={{ margin: 0, fontSize: 15, color: 'var(--text-primary)' }}>Register Agent</h3>
        <button onClick={onClose} style={BTN_SM}>Cancel ×</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, marginBottom: 10 }}>
        <div><label style={LABEL}>Agent ID</label><input value={id} onChange={e => setId(e.target.value)} placeholder="my-agent" style={INPUT} /></div>
        <div><label style={LABEL}>Display Name</label><input value={name} onChange={e => setName(e.target.value)} placeholder="My Agent" style={INPUT} /></div>
        <div><label style={LABEL}>Type</label>
          <select value={type} onChange={e => setType(e.target.value)} style={INPUT}>
            <option value="single-agent">Single Agent</option>
            <option value="multi-agent">Multi-Agent</option>
            <option value="mcp-tool-server">MCP Tool Server</option>
          </select>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10, marginBottom: 10 }}>
        <div><label style={LABEL}>Agent Runtime ARN</label><input value={arn} onChange={e => setArn(e.target.value)} placeholder="arn:aws:bedrock-agentcore:..." style={INPUT} /></div>
        <div><label style={LABEL}>System Prompt (Langfuse name)</label><input value={promptName} onChange={e => setPromptName(e.target.value)} placeholder="fsi-trade-ops-agent" style={INPUT} /></div>
      </div>
      <div style={{ marginBottom: 10 }}><label style={LABEL}>Description</label><input value={description} onChange={e => setDescription(e.target.value)} style={INPUT} /></div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 }}>
        <div><label style={LABEL}>Tools (comma-separated)</label><input value={tools} onChange={e => setTools(e.target.value)} placeholder="lookup_trade, check_settlement" style={INPUT} /></div>
        <div><label style={LABEL}>Sub-Agents (comma-separated, for multi-agent)</label><input value={subAgents} onChange={e => setSubAgents(e.target.value)} placeholder="equities, fi, risk" style={INPUT} /></div>
      </div>
      {error && <div style={{ fontSize: 12, color: '#ef4444', marginBottom: 8 }}>{error}</div>}
      <button onClick={handleSave} disabled={saving} style={{ ...BTN, opacity: saving ? 0.5 : 1 }}>{saving ? 'Saving...' : 'Register Agent'}</button>
    </div>
  )
}

const BTN = { padding: '7px 14px', fontSize: 12, fontWeight: 600, borderRadius: 6, background: 'rgba(255,255,255,0.04)', color: '#cbd5e1', border: '1px solid #2a3555', cursor: 'pointer' }
const BTN_SM = { padding: '4px 10px', fontSize: 11, fontWeight: 600, borderRadius: 4, background: 'transparent', color: '#94a3b8', border: '1px solid #2a3555', cursor: 'pointer' }
const LABEL = { display: 'block', fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 3 }
const INPUT = { width: '100%', padding: '7px 10px', fontSize: 12, background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid #2a3555', borderRadius: 6, outline: 'none' }
const FIELD_LABEL = { fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 2 }
const FIELD_VALUE = { color: '#cbd5e1', fontFamily: 'monospace', fontSize: 12 }
