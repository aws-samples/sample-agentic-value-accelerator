// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { api } from '../utils/api'

export default function Trends() {
  const [overview, setOverview] = useState({ trends: [], summary: {} })
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState('all') // 'all' | 'improving' | 'regressing' | 'volatile'
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState(null)

  useEffect(() => {
    api.getTrendsOverview()
      .then(setOverview)
      .catch(() => setOverview({ trends: [], summary: {} }))
      .finally(() => setLoading(false))
  }, [])

  const { trends = [], summary = {} } = overview

  const filtered = useMemo(() => {
    let rows = trends
    if (view === 'improving') rows = rows.filter(r => r.direction === 'up')
    if (view === 'regressing') rows = rows.filter(r => r.direction === 'down')
    if (view === 'volatile') rows = [...rows].sort((a, b) => b.volatility - a.volatility).slice(0, 20)
    if (search) {
      const q = search.toLowerCase()
      rows = rows.filter(r => r.system_id.toLowerCase().includes(q) || r.metric_name.toLowerCase().includes(q))
    }
    return rows
  }, [trends, view, search])

  if (loading) return <div className="empty-state"><h3>Loading trends...</h3></div>

  if (trends.length === 0) {
    return (
      <div>
        <h1 className="page-title">Metric Trends</h1>
        <div className="empty-state">
          <h3>Not enough data yet</h3>
          <p style={{ color: 'var(--text-muted)' }}>
            Trends compare metric values across runs of the same system. Run the evaluation pipeline at least twice to see how metrics move over time.
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>
            Each pipeline run produces 6 rows (one per phase). Two runs gives you 12 data points across 6 system_ids.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div>
      <h1 className="page-title">Metric Trends</h1>
      <p className="page-subtitle" style={{ color: 'var(--text-muted)', marginBottom: 16 }}>
        Every (system × metric) series, sorted by biggest change. Click a row to see the chart inline.
      </p>

      {/* Summary */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginBottom: 20 }}>
        <SummaryCard label="Total series" value={summary.total_series ?? 0} accent="#06b6d4" />
        <SummaryCard label="Improving" value={summary.improving_count ?? 0} accent="#10b981" />
        <SummaryCard label="Regressing" value={summary.regressing_count ?? 0} accent="#ef4444" />
        <SummaryCard label="Stable" value={summary.stable_count ?? 0} accent="#94a3b8" />
      </div>

      {/* Filter bar */}
      <div className="card" style={{ padding: 12, marginBottom: 14, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <FilterPill label="All" active={view === 'all'} onClick={() => setView('all')} count={trends.length} color="#06b6d4" />
          <FilterPill label="Regressing" active={view === 'regressing'} onClick={() => setView('regressing')} count={summary.regressing_count} color="#ef4444" />
          <FilterPill label="Improving" active={view === 'improving'} onClick={() => setView('improving')} count={summary.improving_count} color="#10b981" />
          <FilterPill label="Most volatile" active={view === 'volatile'} onClick={() => setView('volatile')} count={Math.min(20, trends.length)} color="#f59e0b" />
        </div>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search system or metric..."
          style={{
            flex: 1, minWidth: 200, padding: '6px 10px', fontSize: 12,
            background: 'var(--bg-card)', color: 'var(--text-primary)',
            border: '1px solid var(--border)', borderRadius: 6,
          }}
        />
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{filtered.length} series shown</span>
      </div>

      {/* Series list */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {filtered.map((r, i) => {
          const id = `${r.system_id}::${r.metric_name}`
          const isOpen = expanded === id
          const dirColor = r.direction === 'up' ? '#10b981' : r.direction === 'down' ? '#ef4444' : '#94a3b8'
          const dirIcon = r.direction === 'up' ? '↑' : r.direction === 'down' ? '↓' : '→'

          return (
            <div key={id} className="card" style={{ borderLeft: `3px solid ${dirColor}`, padding: 0 }}>
              <button
                onClick={() => setExpanded(isOpen ? null : id)}
                style={{
                  width: '100%', padding: '12px 16px', background: 'transparent',
                  border: 'none', cursor: 'pointer', textAlign: 'left',
                  display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
                }}
              >
                <span style={{ fontSize: 18, fontWeight: 800, color: dirColor, minWidth: 18 }}>{dirIcon}</span>
                <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    <code style={{ fontFamily: 'monospace', fontSize: 12, color: '#06b6d4' }}>{r.system_id}</code>
                    <span style={{ margin: '0 6px', color: 'var(--text-muted)' }}>·</span>
                    <span style={{ color: 'var(--text-secondary)' }}>{r.metric_name}</span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                    {r.data_points} runs · first {new Date(r.first_ts).toLocaleDateString()} → latest {new Date(r.latest_ts).toLocaleDateString()}
                  </div>
                </div>
                <Stat label="latest" val={r.latest} mono />
                <Stat label="avg" val={r.average} mono />
                <Stat label="Δ" val={`${r.delta >= 0 ? '+' : ''}${r.delta}`} color={dirColor} mono />
                <Stat label="%" val={r.pct_change != null ? `${r.pct_change >= 0 ? '+' : ''}${r.pct_change}%` : '—'} color={dirColor} bold />
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{isOpen ? '▾' : '▸'}</span>
              </button>

              {isOpen && (
                <div style={{ padding: '0 16px 16px', borderTop: '1px solid #1e293b' }}>
                  <ResponsiveContainer width="100%" height={220}>
                    <LineChart data={r.series.map(p => ({ ...p, ts: new Date(p.ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }))}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                      <XAxis dataKey="ts" stroke="#64748b" fontSize={11} />
                      <YAxis stroke="#64748b" fontSize={11} />
                      <Tooltip
                        contentStyle={{ background: '#0d1321', border: '1px solid #2a3555', borderRadius: 6, fontSize: 12 }}
                        labelStyle={{ color: '#94a3b8' }}
                      />
                      <Line type="monotone" dataKey="mean" stroke={dirColor} strokeWidth={2} dot={{ r: 3, fill: dirColor }} activeDot={{ r: 5 }} />
                    </LineChart>
                  </ResponsiveContainer>
                  <div style={{ marginTop: 8, padding: 8, background: 'rgba(0,0,0,0.2)', borderRadius: 6, fontSize: 11, color: 'var(--text-muted)' }}>
                    <strong style={{ color: 'var(--text-secondary)' }}>Most recent:</strong>{' '}
                    <Link to={`/runs/${r.latest_job_id}`} style={{ color: '#06b6d4', fontFamily: 'monospace' }}>{r.latest_job_id}</Link>
                    {' · '}min {r.series.reduce((a, b) => Math.min(a, b.mean), Infinity).toFixed(4)}
                    {' · '}max {r.series.reduce((a, b) => Math.max(a, b.mean), -Infinity).toFixed(4)}
                    {' · '}volatility {r.volatility.toFixed(3)}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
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

function FilterPill({ label, active, onClick, count, color }) {
  return (
    <button onClick={onClick} style={{
      padding: '5px 12px', borderRadius: 999, fontSize: 11, fontWeight: 600,
      background: active ? `${color}15` : 'transparent',
      color: active ? color : 'var(--text-secondary)',
      border: `1px solid ${active ? color : 'var(--border)'}`,
      cursor: 'pointer',
    }}>
      {label} <span style={{ opacity: 0.6, marginLeft: 4 }}>{count != null ? `(${count})` : ''}</span>
    </button>
  )
}

function Stat({ label, val, mono, color, bold }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', minWidth: 60 }}>
      <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{label}</span>
      <span style={{
        fontSize: 12, color: color || 'var(--text-primary)',
        fontFamily: mono ? 'monospace' : 'inherit',
        fontWeight: bold ? 700 : 500,
      }}>{val}</span>
    </div>
  )
}
