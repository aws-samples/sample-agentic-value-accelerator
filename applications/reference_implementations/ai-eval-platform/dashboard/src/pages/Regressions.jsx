// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../utils/api'

export default function Regressions() {
  const [data, setData] = useState({ regressions: [], summary: {} })
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState('all')

  useEffect(() => {
    api.getRegressions()
      .then(d => {
        // Backend may return either {regressions, summary} or a bare list (legacy)
        if (Array.isArray(d)) {
          setData({
            regressions: d.map(r => ({ ...r, worst_metrics: [], vs_baseline: [] })),
            summary: { total_failed: d.length, total_runs_seen: d.length, by_type: {}, by_system: {} },
          })
        } else {
          setData(d)
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  const { regressions = [], summary = {} } = data
  const filtered = filter === 'all' ? regressions : regressions.filter(r => r.system_type === filter)
  const types = [...new Set(regressions.map(r => r.system_type))].sort()
  const failureRate = summary.total_runs_seen ? ((summary.total_failed / summary.total_runs_seen) * 100).toFixed(1) : '0.0'

  const fmt = (n) => (typeof n === 'number' ? n.toFixed(4) : '—')
  const fmtPct = (n) => (typeof n === 'number' ? `${n >= 0 ? '+' : ''}${n.toFixed(1)}%` : '—')

  if (loading) return <div className="empty-state"><h3>Loading regressions...</h3></div>

  return (
    <div>
      <h1 className="page-title">Regressions</h1>
      <p className="page-subtitle" style={{ color: 'var(--text-muted)', marginBottom: 16 }}>
        Failed evaluation runs with the metrics that broke their thresholds, compared against the last passing run for the same system.
      </p>

      {/* Summary cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 20 }}>
        <SummaryCard label="Failed runs" value={summary.total_failed ?? 0} accent="#ef4444" />
        <SummaryCard label="Out of total" value={summary.total_runs_seen ?? 0} accent="#06b6d4" />
        <SummaryCard label="Failure rate" value={`${failureRate}%`} accent={parseFloat(failureRate) > 20 ? '#ef4444' : '#f59e0b'} />
        <SummaryCard label="Affected systems" value={Object.keys(summary.by_system || {}).length} accent="#a855f7" />
      </div>

      {/* By-type breakdown */}
      {Object.keys(summary.by_type || {}).length > 0 && (
        <div className="card" style={{ padding: 14, marginBottom: 16, background: 'rgba(239,68,68,0.04)', border: '1px solid rgba(239,68,68,0.2)' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#ef4444', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>Failures by phase</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Pill label="all" count={summary.total_failed} active={filter === 'all'} onClick={() => setFilter('all')} color="#94a3b8" />
            {Object.entries(summary.by_type).sort((a, b) => b[1] - a[1]).map(([t, n]) => (
              <Pill key={t} label={t} count={n} active={filter === t} onClick={() => setFilter(t)} color="#ef4444" />
            ))}
          </div>
        </div>
      )}

      {regressions.length === 0 ? (
        <div className="empty-state">
          <h3>✅ No regressions</h3>
          <p>All evaluations are passing their thresholds. Re-run the pipeline to refresh.</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {filtered.map(r => (
            <div key={r.job_id} className="card" style={{ padding: 16, borderLeft: '3px solid #ef4444' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
                <div>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                    <Link to={`/runs/${r.job_id}`} style={{ fontFamily: 'monospace', fontSize: 13, color: '#06b6d4', textDecoration: 'none' }}>{r.job_id}</Link>
                    <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: 'rgba(239,68,68,0.15)', color: '#ef4444', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{r.system_type}</span>
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{r.system_id}</span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                    {new Date(r.timestamp).toLocaleString()} · dataset {r.dataset_id || 'n/a'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Link to={`/runs/${r.job_id}`}
                    style={{ fontSize: 11, color: '#a855f7', padding: '4px 8px', borderRadius: 4, border: '1px solid rgba(168,85,247,0.3)', textDecoration: 'none' }}>
                    Open run →
                  </Link>
                </div>
              </div>

              {/* Why it failed — worst metrics */}
              {r.worst_metrics && r.worst_metrics.length > 0 && (
                <div style={{ marginTop: 12, padding: 10, background: 'rgba(0,0,0,0.2)', borderRadius: 6 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 8 }}>
                    Worst-scoring metrics in this run
                  </div>
                  {r.worst_metrics.map((m, i) => {
                    const baseline = r.vs_baseline?.find(b => b.name === m.name)
                    return (
                      <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderTop: i > 0 ? '1px solid #1e293b' : 'none' }}>
                        <span style={{ fontSize: 12, color: 'var(--text-primary)', fontFamily: 'monospace' }}>{m.name}</span>
                        <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
                          <span style={{ fontSize: 12, color: '#ef4444', fontWeight: 600 }}>{fmt(m.mean)}</span>
                          {baseline && (
                            <>
                              <span style={{ fontSize: 10, color: '#64748b' }}>vs</span>
                              <span style={{ fontSize: 11, color: '#94a3b8' }}>{fmt(baseline.baseline)} baseline</span>
                              <span style={{ fontSize: 11, fontWeight: 700, color: baseline.diff < 0 ? '#ef4444' : '#10b981' }}>
                                {fmtPct(baseline.pct)}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    )
                  })}
                  {r.baseline_job_id && (
                    <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed #1e293b', fontSize: 10, color: '#64748b' }}>
                      Baseline = last passing run <Link to={`/runs/${r.baseline_job_id}`} style={{ color: '#06b6d4' }}>{r.baseline_job_id}</Link>
                      {r.baseline_timestamp && ` (${new Date(r.baseline_timestamp).toLocaleString()})`}
                    </div>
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

function SummaryCard({ label, value, accent }) {
  return (
    <div className="card" style={{ padding: '14px 18px', borderLeft: `3px solid ${accent}` }}>
      <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: 'var(--text-primary)' }}>{value}</div>
    </div>
  )
}

function Pill({ label, count, active, onClick, color }) {
  return (
    <button onClick={onClick} style={{
      padding: '4px 10px', borderRadius: 999, border: `1px solid ${active ? color : 'var(--border)'}`,
      background: active ? `${color}15` : 'transparent', color: active ? color : 'var(--text-secondary)',
      fontSize: 11, fontWeight: 600, cursor: 'pointer',
    }}>
      {label} <span style={{ opacity: 0.6, marginLeft: 4 }}>({count})</span>
    </button>
  )
}
