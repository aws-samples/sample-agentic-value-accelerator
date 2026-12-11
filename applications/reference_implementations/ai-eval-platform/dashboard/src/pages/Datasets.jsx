// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { api } from '../utils/api'

export default function Datasets() {
  const [datasets, setDatasets] = useState([])
  const [loading, setLoading] = useState(true)
  const [expandedSet, setExpandedSet] = useState(new Set())
  const [previews, setPreviews] = useState({})
  const [showCreate, setShowCreate] = useState(false)

  const load = () => {
    setLoading(true)
    api.listDatasets().then(setDatasets).catch(() => setDatasets([])).finally(() => setLoading(false))
  }
  useEffect(() => { load() }, [])

  const toggle = async (id) => {
    const next = new Set(expandedSet)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
      if (!previews[id]) {
        try {
          const data = await api.getDataset(id)
          setPreviews(prev => ({ ...prev, [id]: data }))
        } catch { /* leave empty */ }
      }
    }
    setExpandedSet(next)
  }

  if (loading) return <div className="empty-state"><h3>Loading datasets...</h3></div>

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title" style={{ marginBottom: 4 }}>Eval / Ground-Truth Test Datasets</h1>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
            Input + expected ground truth for each evaluation phase. The pipeline scores actual output against these. Each dataset is locked to one phase.
          </p>
        </div>
        <button onClick={() => setShowCreate(true)} style={BTN}>+ New Dataset</button>
      </div>

      {showCreate && <CreateDataset onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); load() }} />}

      {datasets.length === 0 ? (
        <div className="empty-state"><h3>No datasets yet</h3></div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {datasets.map(d => (
            <div key={d.dataset_id} className="card" style={{ padding: 0, borderLeft: '2px solid #2a3555' }}>
              <div onClick={() => toggle(d.dataset_id)} style={{ padding: '14px 18px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>{d.name}</div>
                  <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                    {d.sample_count} samples · {d.phase && <span style={{ marginRight: 6 }}>phase: {d.phase}</span>}
                    {(d.tags || []).map(t => <span key={t} style={{ padding: '1px 5px', borderRadius: 3, fontSize: 9, background: 'rgba(255,255,255,0.04)', color: '#94a3b8', border: '1px solid #2a3555', marginRight: 4 }}>{t}</span>)}
                  </div>
                </div>
                <span style={{ color: '#64748b', fontSize: 12 }}>{expandedSet.has(d.dataset_id) ? '▾' : '▸'}</span>
              </div>

              {expandedSet.has(d.dataset_id) && (
                <div style={{ borderTop: '1px solid #1e293b', padding: '10px 18px' }}>
                  <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 8 }}>{d.description}</div>
                  {previews[d.dataset_id] ? (
                    <>
                      <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: 4 }}>
                        Preview ({(previews[d.dataset_id].preview || []).length} of {d.sample_count} rows)
                      </div>
                      <div style={{ maxHeight: 300, overflow: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                          <thead>
                            <tr>
                              {(d.fields || Object.keys((previews[d.dataset_id].preview || [])[0] || {})).map(f => (
                                <th key={f} style={TH}>{f}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {(previews[d.dataset_id].preview || []).map((row, i) => (
                              <tr key={i} style={{ borderBottom: '1px solid #1e293b' }}>
                                {(d.fields || Object.keys(row)).map(f => (
                                  <td key={f} style={TD}>
                                    {typeof row[f] === 'string' ? row[f].slice(0, 120) : JSON.stringify(row[f]).slice(0, 80)}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div style={{ marginTop: 8, fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>
                        S3: s3://{previews[d.dataset_id].s3_key}
                      </div>
                    </>
                  ) : (
                    <div style={{ fontSize: 11, color: '#64748b' }}>Loading preview...</div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function CreateDataset({ onClose, onCreated }) {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [phase, setPhase] = useState('model')
  const [tags, setTags] = useState('')
  const [rows, setRows] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  const handleSave = async () => {
    if (!id.trim() || !rows.trim()) { setError('ID and rows are required'); return }
    setSaving(true); setError(null)
    try {
      const parsedRows = rows.trim().split('\n').map(line => JSON.parse(line))
      const fields = Object.keys(parsedRows[0] || {})
      await api.createDataset({
        dataset_id: id.trim(), name: name.trim() || id.trim(),
        description, phase, fields, sample_count: parsedRows.length,
        tags: tags ? tags.split(',').map(t => t.trim()).filter(Boolean) : [],
      })
      await api.uploadDatasetRows(id.trim(), parsedRows)
      onCreated()
    } catch (e) { setError(e.message) } finally { setSaving(false) }
  }

  return (
    <div className="card" style={{ padding: 18, marginBottom: 16, border: '1px solid #2a3555' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
        <h3 style={{ margin: 0, fontSize: 15, color: 'var(--text-primary)' }}>New Dataset</h3>
        <button onClick={onClose} style={BTN_SM}>Cancel ×</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, marginBottom: 10 }}>
        <div><label style={LABEL}>Dataset ID</label><input value={id} onChange={e => setId(e.target.value)} placeholder="fsi-custom-qa" style={INPUT} /></div>
        <div><label style={LABEL}>Display Name</label><input value={name} onChange={e => setName(e.target.value)} placeholder="My Custom QA Set" style={INPUT} /></div>
        <div><label style={LABEL}>Phase</label>
          <select value={phase} onChange={e => setPhase(e.target.value)} style={INPUT}>
            <option value="model">Model</option><option value="prompt">Prompt</option>
            <option value="rag">RAG</option><option value="agent">Agent</option>
            <option value="multi-agent">Multi-Agent</option><option value="safety">Safety</option>
          </select>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10, marginBottom: 10 }}>
        <div><label style={LABEL}>Description</label><input value={description} onChange={e => setDescription(e.target.value)} style={INPUT} /></div>
        <div><label style={LABEL}>Tags (comma-separated)</label><input value={tags} onChange={e => setTags(e.target.value)} placeholder="fsi, qa" style={INPUT} /></div>
      </div>
      <div style={{ marginBottom: 10 }}>
        <label style={LABEL}>Data (JSONL — one JSON object per line)</label>
        <textarea value={rows} onChange={e => setRows(e.target.value)} rows={6} placeholder='{"prompt": "What is T+1?", "reference": "T+1 means..."}' style={{ ...INPUT, resize: 'vertical', fontFamily: 'monospace', fontSize: 11 }} />
      </div>
      {error && <div style={{ fontSize: 12, color: '#ef4444', marginBottom: 8 }}>{error}</div>}
      <button onClick={handleSave} disabled={saving} style={{ ...BTN, opacity: saving ? 0.5 : 1 }}>{saving ? 'Saving...' : 'Create Dataset'}</button>
    </div>
  )
}

const BTN = { padding: '7px 14px', fontSize: 12, fontWeight: 600, borderRadius: 6, background: 'rgba(255,255,255,0.04)', color: '#cbd5e1', border: '1px solid #2a3555', cursor: 'pointer' }
const BTN_SM = { padding: '4px 10px', fontSize: 11, fontWeight: 600, borderRadius: 4, background: 'transparent', color: '#94a3b8', border: '1px solid #2a3555', cursor: 'pointer' }
const LABEL = { display: 'block', fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 3 }
const INPUT = { width: '100%', padding: '7px 10px', fontSize: 12, background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid #2a3555', borderRadius: 6, outline: 'none' }
const TH = { textAlign: 'left', padding: '6px 8px', fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', borderBottom: '1px solid #1e293b' }
const TD = { padding: '6px 8px', color: '#cbd5e1', fontSize: 11 }
