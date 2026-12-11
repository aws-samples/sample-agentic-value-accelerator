// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../utils/api'
import { getConfig } from '../utils/config'
import StatusBadge from '../components/StatusBadge'

export default function PromptComparison() {
  const [runs, setRuns] = useState([])
  const [selected, setSelected] = useState(new Set())
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    api.listRuns({ limit: 100 }).then(r => setRuns(r.filter(x => x.system_type === 'prompt'))).catch(() => {})
  }, [])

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
      <h1 className="page-title">Prompt Comparison</h1>

      {/* Info card showing what's being compared */}
      <div className="card" style={{ padding: 16, marginBottom: 16, background: 'rgba(139, 92, 246, 0.05)', border: '1px solid rgba(139, 92, 246, 0.2)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h3 style={{ fontSize: 14, margin: 0, color: '#8b5cf6' }}>Promptfoo Evaluation</h3>
            <p style={{ fontSize: 12, color: '#94a3b8', margin: '4px 0 0' }}>
              Compares prompt variants using assertion-based scoring. Model: <strong>us.amazon.nova-pro-v1:0</strong>
            </p>
            <p style={{ fontSize: 11, color: '#64748b', margin: '2px 0 0' }}>
              System prompts tested: "trade operations assistant" vs "senior operations analyst (fixed income)"
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {getConfig().langfuseUrl && <a href={getConfig().langfuseUrl} target="_blank" rel="noopener noreferrer"
              style={{ padding: '5px 12px', background: 'rgba(245, 158, 11, 0.1)', color: '#f59e0b', border: '1px solid rgba(245, 158, 11, 0.3)', borderRadius: 6, textDecoration: 'none', fontSize: 11, fontWeight: 600 }}>
              📊 Langfuse
            </a>}
            <a href="https://www.promptfoo.dev/docs/intro" target="_blank" rel="noopener noreferrer"
              style={{ padding: '5px 12px', background: 'rgba(6, 182, 212, 0.1)', color: '#06b6d4', border: '1px solid rgba(6, 182, 212, 0.3)', borderRadius: 6, textDecoration: 'none', fontSize: 11, fontWeight: 600 }}>
              📖 Promptfoo Docs
            </a>
          </div>
        </div>
      </div>

      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h3 style={{ fontSize: 14, color: '#687078', margin: 0 }}>Select 2 prompt runs to compare</h3>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span style={{ fontSize: 13, color: selected.size === 2 ? '#1b9e3e' : '#687078' }}>
              {selected.size}/2 selected
            </span>
            <button onClick={doCompare} disabled={selected.size !== 2}
              style={{ padding: '6px 16px', background: selected.size === 2 ? '#0073bb' : '#ccc',
                color: 'white', border: 'none', borderRadius: 6, cursor: selected.size === 2 ? 'pointer' : 'not-allowed', fontSize: 13 }}>
              Compare
            </button>
            {selected.size > 0 && (
              <button onClick={() => { setSelected(new Set()); setResult(null) }}
                style={{ padding: '6px 12px', background: 'white', color: '#687078', border: '1px solid #ccc', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>
                Clear
              </button>
            )}
          </div>
        </div>

        {runs.length > 0 ? (
          <table>
            <thead><tr><th style={{ width: 40 }}></th><th>Job ID</th><th>System</th><th>Time</th><th>Status</th></tr></thead>
            <tbody>
              {runs.map(r => (
                <tr key={r.job_id}
                  onClick={() => toggle(r.job_id)}
                  style={{ cursor: 'pointer', background: selected.has(r.job_id) ? '#e8f4fd' : 'transparent' }}>
                  <td>
                    <input type="checkbox" checked={selected.has(r.job_id)}
                      onChange={() => toggle(r.job_id)}
                      disabled={selected.size >= 2 && !selected.has(r.job_id)}
                      style={{ cursor: 'pointer' }} />
                  </td>
                  <td><Link to={`/runs/${r.job_id}`} onClick={e => e.stopPropagation()}>{r.job_id}</Link></td>
                  <td>{r.system_id}</td>
                  <td>{new Date(r.timestamp).toLocaleString()}</td>
                  <td><StatusBadge passed={r.pass_fail} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p style={{ color: '#687078' }}>No prompt evaluation runs yet. Run the e2e demo to generate prompt comparison data.</p>}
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
