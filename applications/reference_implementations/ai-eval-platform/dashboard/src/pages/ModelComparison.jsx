// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../utils/api'
import StatusBadge from '../components/StatusBadge'

export default function ModelComparison() {
  const [runs, setRuns] = useState([])
  const [selected, setSelected] = useState(new Set())
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => { api.listRuns({ limit: 100 }).then(setRuns).catch(() => {}) }, [])

  const modelRuns = runs.filter(r => r.system_type === 'model' && !r.system_id?.startsWith('safety-') && !r.system_id?.startsWith('promptfoo-'))

  const toggle = (jobId) => {
    const next = new Set(selected)
    if (next.has(jobId)) next.delete(jobId)
    else next.add(jobId)
    setSelected(next)
  }

  const doCompare = () => {
    const ids = [...selected]
    if (ids.length !== 2) return
    setError(null)
    setResult(null)
    api.compare(ids[0], ids[1]).then(setResult).catch(e => setError(e.message))
  }

  return (
    <div>
      <h1 className="page-title">Model Comparison</h1>
      <p className="page-subtitle">Select 2 model evaluation runs to compare metrics side-by-side. Run evaluations with different models (e.g., nova-lite vs nova-pro) to populate this view.</p>

      <div className="card" style={{ padding: 20, marginBottom: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <span style={{ fontSize: '12px', color: selected.size === 2 ? '#10b981' : '#64748b' }}>
            {selected.size}/2 selected
          </span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button onClick={doCompare} disabled={selected.size !== 2}
              style={{ padding: '7px 18px', background: selected.size === 2 ? 'linear-gradient(135deg, #3b82f6, #8b5cf6)' : '#1a2035',
                color: selected.size === 2 ? 'white' : '#64748b', border: selected.size === 2 ? 'none' : '1px solid #2a3555', borderRadius: '8px', cursor: selected.size === 2 ? 'pointer' : 'not-allowed', fontSize: '12px', fontWeight: 600 }}>
              Compare
            </button>
            {selected.size > 0 && (
              <button onClick={() => { setSelected(new Set()); setResult(null) }}
                style={{ padding: '6px 12px', background: 'transparent', color: '#64748b', border: '1px solid #2a3555', borderRadius: '6px', cursor: 'pointer', fontSize: '11px' }}>
                Clear
              </button>
            )}
          </div>
        </div>

        {modelRuns.length > 0 ? (
          <table>
            <thead><tr><th style={{ width: 40 }}></th><th>Job ID</th><th>Model</th><th>Time</th><th>Status</th></tr></thead>
            <tbody>
              {modelRuns.map(r => (
                <tr key={r.job_id}
                  onClick={() => toggle(r.job_id)}
                  style={{ cursor: 'pointer', background: selected.has(r.job_id) ? 'rgba(59,130,246,0.08)' : 'transparent' }}>
                  <td>
                    <input type="checkbox" checked={selected.has(r.job_id)}
                      onChange={() => toggle(r.job_id)}
                      disabled={selected.size >= 2 && !selected.has(r.job_id)}
                      style={{ cursor: 'pointer' }} />
                  </td>
                  <td><Link to={`/runs/${r.job_id}`} onClick={e => e.stopPropagation()} style={{ fontFamily: 'monospace', fontSize: '12px' }}>{r.job_id}</Link></td>
                  <td style={{ color: '#94a3b8' }}>{r.system_id}</td>
                  <td style={{ color: '#64748b', fontSize: '12px' }}>{new Date(r.timestamp).toLocaleString()}</td>
                  <td><StatusBadge passed={r.pass_fail} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <div>
          <p style={{ color: '#64748b' }}>No model runs yet. Run a model evaluation first.</p>
          <p style={{ color: '#475569', fontSize: 12, marginTop: 8 }}>
            💡 To compare models, run the evaluation pipeline twice with different models:<br/>
            <code style={{ color: '#06b6d4' }}>{'agentcore invoke --prompt \'{"model":"us.amazon.nova-pro-v1:0"}\''}</code><br/>
            <code style={{ color: '#06b6d4' }}>{'agentcore invoke --prompt \'{"model":"us.amazon.nova-lite-v1:0"}\''}</code>
          </p>
        </div>}
      </div>

      {error && <div className="card" style={{ padding: 20, color: '#d13212' }}>{error}</div>}

      {result && (
        <div className="card" style={{ padding: 20 }}>
          <h3 style={{ fontSize: 16, marginBottom: 12 }}>Comparison Results</h3>
          <table>
            <thead><tr><th>Metric</th><th>Run 1</th><th>Run 2</th><th>Diff</th><th>% Change</th></tr></thead>
            <tbody>
              {(result.metrics || []).map(m => (
                <tr key={m.metric}>
                  <td><strong>{m.metric}</strong></td>
                  <td>{m.job_1_mean?.toFixed(4) ?? '—'}</td>
                  <td>{m.job_2_mean?.toFixed(4) ?? '—'}</td>
                  <td style={{ color: (m.absolute_diff || 0) >= 0 ? '#1b9e3e' : '#d13212' }}>
                    {m.absolute_diff != null ? `${m.absolute_diff >= 0 ? '+' : ''}${m.absolute_diff.toFixed(4)}` : '—'}
                  </td>
                  <td style={{ color: (m.pct_diff || 0) >= 0 ? '#1b9e3e' : '#d13212' }}>
                    {m.pct_diff != null ? `${m.pct_diff >= 0 ? '+' : ''}${m.pct_diff.toFixed(1)}%` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
