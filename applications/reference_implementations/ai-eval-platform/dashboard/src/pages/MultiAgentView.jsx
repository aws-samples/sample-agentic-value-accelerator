// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../utils/api'

export default function MultiAgentView() {
  const [runs, setRuns] = useState([])
  const [selectedId, setSelectedId] = useState('')
  const [trajData, setTrajData] = useState(null)
  const [showTrajectory, setShowTrajectory] = useState(false)

  useEffect(() => {
    api.listRuns({ limit: 100 }).then(r => setRuns(r.filter(x => x.system_type === 'multi-agent'))).catch(() => {})
  }, [])

  const [loadError, setLoadError] = useState(null)

  // Read the recorded run and render what was actually observed.
  //
  // This used to call a `/agents/multi/{id}` endpoint that does not exist in the
  // API, and on the resulting 404 it fell back to a hardcoded "researcher ->
  // resolver" trajectory complete with invented trade ids, notionals and
  // latencies. Because the endpoint 404s every time, that fallback was the ONLY
  // thing this page ever displayed. Fabricated numbers rendered as a passing
  // result are the worst failure mode an evaluation platform can have, so there
  // is no fallback now: if the run cannot be read, the page says so.
  const loadTrajectory = (id) => {
    setSelectedId(id)
    setShowTrajectory(true)
    setTrajData(null)
    setLoadError(null)
    api.getRun(id)
      .then((run) => {
        const cfg = run?.config || {}
        if (!cfg.agent_trajectories) {
          setLoadError(
            'This run recorded no per-agent trajectories. Runs evaluated from telemetry ' +
            'store them; older runs from the in-process fallback do not.'
          )
          return
        }
        setTrajData({
          trajectory: {
            task: cfg.task,
            success: (run.pass_fail ?? null) === true,
            agent_trajectories: cfg.agent_trajectories,
            handoffs: cfg.handoffs || [],
          },
          agentsObserved: cfg.agents_observed || Object.keys(cfg.agent_trajectories),
          perScenario: cfg.per_scenario || null,
          traceId: cfg.trace_id || null,
        })
      })
      .catch((e) => setLoadError(e?.message || 'Could not load this run.'))
  }

  // Agent names are read from the trace, so they are not a fixed set. Known ones
  // get a stable colour; anything else is coloured deterministically from its
  // name rather than defaulting to a single shared colour.
  const agentColors = {
    orchestrator: '#a855f7',
    equities: '#06b6d4',
    fixed_income: '#f59e0b',
    risk: '#ef4444',
    unattributed: '#64748b',
  }
  const palette = ['#06b6d4', '#f59e0b', '#a855f7', '#22c55e', '#ef4444', '#eab308']
  const colorFor = (name) => {
    if (agentColors[name]) return agentColors[name]
    let h = 0
    for (let i = 0; i < String(name).length; i++) h = (h * 31 + String(name).charCodeAt(i)) % 997
    return palette[h % palette.length]
  }

  return (
    <div>
      <h1 className="page-title">Multi-Agent Coordination</h1>
      <p className="page-subtitle">Visual flow showing how agents collaborate, hand off context, and resolve tasks</p>

      {/* Runs Table */}
      <div className="card" style={{ padding: 20, marginBottom: 20 }}>
        {runs.length > 0 ? (
          <table>
            <thead>
              <tr><th>Job ID</th><th>System</th><th>Time</th><th>Status</th><th>Action</th></tr>
            </thead>
            <tbody>
              {runs.map(r => (
                <tr key={r.job_id} style={selectedId === r.job_id ? { background: 'rgba(59,130,246,0.05)' } : {}}>
                  <td><Link to={`/runs/${r.job_id}`} style={{ color: '#06b6d4', textDecoration: 'none', fontFamily: 'monospace', fontSize: '12px' }}>{r.job_id}</Link></td>
                  <td style={{ color: 'var(--text-secondary)' }}>{r.system_id}</td>
                  <td style={{ color: 'var(--text-muted)', fontSize: '12px' }}>{new Date(r.timestamp).toLocaleString()}</td>
                  <td><span className={`badge ${r.pass_fail ? 'pass' : 'fail'}`}>{r.pass_fail ? 'PASS' : 'FAIL'}</span></td>
                  <td>
                    <button onClick={() => loadTrajectory(r.job_id)} style={{
                      padding: '5px 14px',
                      background: 'rgba(139, 92, 246, 0.1)',
                      color: '#8b5cf6',
                      border: '1px solid rgba(139, 92, 246, 0.3)',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      fontSize: '11px',
                      fontWeight: 600,
                    }}>
                      View Trajectories →
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p style={{ color: 'var(--text-muted)' }}>No multi-agent runs yet.</p>}
      </div>

      {/* Multi-Agent Trajectory Visual */}
      {showTrajectory && loadError && (
        <div style={{ marginTop: 16, padding: 12, borderRadius: 8, background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.35)', fontSize: 13, color: '#fca5a5' }}>
          {loadError}
        </div>
      )}
      {showTrajectory && trajData && trajData.trajectory && (
        <div className="card" style={{ padding: 24 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
            <div>
              <h3 style={{ fontSize: '16px', fontWeight: 700 }}>Multi-Agent Decision Flow</h3>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
                {trajData.trajectory.task}
              </p>
            </div>
            <button onClick={() => setShowTrajectory(false)} style={{
              background: 'var(--bg-card)',
              border: '1px solid var(--border)',
              borderRadius: '8px',
              color: 'var(--text-secondary)',
              padding: '6px 12px',
              cursor: 'pointer',
              fontSize: '12px',
            }}>Close ×</button>
          </div>

          {/* Agent Lanes */}
          <div style={{ display: 'flex', gap: '20px', flexWrap: 'wrap' }}>
            {Object.entries(trajData.trajectory.agent_trajectories || {}).map(([agentName, agentTraj]) => {
              const color = colorFor(agentName)
              return (
                <div key={agentName} style={{ flex: '1', minWidth: '300px' }}>
                  {/* Agent Header */}
                  <div style={{
                    padding: '12px 16px',
                    background: `${color}10`,
                    border: `1px solid ${color}30`,
                    borderRadius: '10px 10px 0 0',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                  }}>
                    <div style={{
                      width: '10px',
                      height: '10px',
                      borderRadius: '50%',
                      background: color,
                    }} />
                    <span style={{ fontSize: '13px', fontWeight: 700, color, textTransform: 'capitalize' }}>
                      {agentName}
                    </span>
                    <span style={{ fontSize: '10px', color: 'var(--text-muted)', marginLeft: 'auto' }}>
                      {agentTraj.steps?.length || 0} steps · {agentTraj.success ? '✓' : '✗'}
                    </span>
                  </div>

                  {/* Steps */}
                  <div style={{
                    border: `1px solid ${color}20`,
                    borderTop: 'none',
                    borderRadius: '0 0 10px 10px',
                    padding: '16px',
                  }}>
                    {(agentTraj.steps || []).map((step, i) => {
                      const isLast = i === agentTraj.steps.length - 1
                      return (
                        <div key={i} style={{ position: 'relative', paddingLeft: '28px', marginBottom: isLast ? 0 : '12px' }}>
                          {/* Line */}
                          {!isLast && (
                            <div style={{
                              position: 'absolute',
                              left: '7px',
                              top: '20px',
                              width: '2px',
                              height: 'calc(100% + 4px)',
                              background: `${color}40`,
                            }} />
                          )}
                          {/* Dot */}
                          <div style={{
                            position: 'absolute',
                            left: '0',
                            top: '6px',
                            width: '14px',
                            height: '14px',
                            borderRadius: '50%',
                            border: `2px solid ${color}`,
                            background: `${color}20`,
                          }} />
                          {/* Content */}
                          <div style={{
                            padding: '8px 12px',
                            background: 'rgba(0,0,0,0.2)',
                            borderRadius: '8px',
                          }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-primary)' }}>
                                {step.action}
                              </span>
                              <span style={{ fontSize: '10px', color: 'var(--text-muted)', fontFamily: 'monospace' }}>
                                {step.latency_ms}ms
                              </span>
                            </div>
                            {step.parameters && Object.keys(step.parameters).length > 0 && (
                              <div style={{ fontSize: '10px', fontFamily: 'monospace', color: '#06b6d4', marginTop: '4px' }}>
                                {JSON.stringify(step.parameters)}
                              </div>
                            )}
                            {step.result && (
                              <div style={{ fontSize: '10px', fontFamily: 'monospace', color: '#10b981', marginTop: '4px', maxHeight: '40px', overflow: 'hidden' }}>
                                → {typeof step.result === 'string' ? step.result.slice(0, 80) : JSON.stringify(step.result).slice(0, 80)}
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>

          {/* Handoffs */}
          {trajData.trajectory.handoffs && trajData.trajectory.handoffs.length > 0 && (
            <div style={{ marginTop: '20px' }}>
              <h4 style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '10px' }}>
                Handoffs
              </h4>
              {trajData.trajectory.handoffs.map((h, i) => (
                <div key={i} style={{
                  padding: '12px 16px',
                  background: 'rgba(245, 158, 11, 0.05)',
                  border: '1px solid rgba(245, 158, 11, 0.2)',
                  borderRadius: '8px',
                  marginBottom: '8px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                }}>
                  <span style={{ fontSize: '13px', fontWeight: 700, color: colorFor(h.from_agent), textTransform: 'capitalize' }}>
                    {h.from_agent}
                  </span>
                  <span style={{ color: 'var(--accent-amber)', fontSize: '16px' }}>→</span>
                  <span style={{ fontSize: '13px', fontWeight: 700, color: colorFor(h.to_agent), textTransform: 'capitalize' }}>
                    {h.to_agent}
                  </span>
                  <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginLeft: 'auto', fontFamily: 'monospace' }}>
                    context: {JSON.stringify(h.context_passed).slice(0, 60)}...
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
