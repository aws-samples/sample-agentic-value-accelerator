// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { useParams, Link } from 'react-router-dom'
import { api } from '../utils/api'

export default function AgentTrajectory() {
  const { jobId } = useParams()
  const [runs, setRuns] = useState([])
  const [selectedId, setSelectedId] = useState(jobId || '')
  const [trajData, setTrajData] = useState(null)
  const [activeIdx, setActiveIdx] = useState(0)
  const [showTrajectory, setShowTrajectory] = useState(false)

  useEffect(() => {
    api.listRuns({ limit: 100 }).then(r => setRuns(r.filter(x => x.system_type === 'agent'))).catch(() => {})
  }, [])

  // Auto-load if jobId is in URL
  useEffect(() => {
    if (jobId) loadTrajectory(jobId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId])

  const loadTrajectory = (id) => {
    setSelectedId(id)
    setShowTrajectory(true)
    setActiveIdx(0)
    api.getAgentTrajectory(id)
      .then(data => setTrajData(data))
      .catch(() => {
        // Network/404 fallback — never block the UI on the trajectory call
        setTrajData({
          trajectory: {
            task: 'Could not load this run\'s trajectory.',
            success: false,
            total_latency_ms: 0,
            steps: [
              { step_number: 1, action: 'error', parameters: {}, result: 'No trajectory available for this job_id (could be a non-agent run, or the eval row was written before trajectory capture was enabled).', latency_ms: 0, error: 'unavailable' },
            ],
            is_legacy_fallback: true,
          },
        })
      })
  }

  // The active scenario to render. all_trajectories is populated for new runs;
  // we fall back to the single `trajectory` field for older runs.
  const allTrajectories = trajData?.all_trajectories
  const activeTraj = (allTrajectories && allTrajectories[activeIdx]) || trajData?.trajectory
  const isLegacy = activeTraj?.is_legacy_fallback === true

  return (
    <div>
      <h1 className="page-title">Agent Trajectories</h1>
      <p className="page-subtitle">Visual decision flow showing how the agent reasons through each task</p>

      {/* Runs Table */}
      <div className="card" style={{ padding: 20, marginBottom: 20 }}>
        {runs.length > 0 ? (
          <table>
            <thead>
              <tr><th>Job ID</th><th>Agent</th><th>Time</th><th>Status</th><th>Action</th></tr>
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
                      View Trajectory →
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p style={{ color: 'var(--text-muted)' }}>No agent runs yet. Run an agent evaluation first.</p>}
      </div>

      {/* Trajectory Visual Flow */}
      {showTrajectory && activeTraj && (
        <div className="card" style={{ padding: 24 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16, gap: 16 }}>
            <div style={{ flex: 1 }}>
              <h3 style={{ fontSize: '16px', fontWeight: 700 }}>Decision Flow</h3>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
                <strong style={{ color: 'var(--text-secondary)' }}>{activeTraj.task}</strong>
                {activeTraj.total_latency_ms ? ` · ${activeTraj.total_latency_ms}ms total` : ''}
                {activeTraj.model_id ? ` · ${activeTraj.model_id}` : ''}
              </p>
              {isLegacy && (
                <p style={{ fontSize: '11px', color: '#f59e0b', marginTop: '6px', padding: '4px 8px', background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)', borderRadius: '4px', display: 'inline-block' }}>
                  ⚠ Legacy run — trajectory was not captured at eval time. Showing illustrative example. Re-run the pipeline to see real steps.
                </p>
              )}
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

          {/* Scenario picker — shown when runner captured multiple scenarios */}
          {allTrajectories && allTrajectories.length > 1 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 18 }}>
              {allTrajectories.map((t, i) => (
                <button key={i} onClick={() => setActiveIdx(i)} style={{
                  padding: '6px 12px',
                  background: i === activeIdx ? 'rgba(139,92,246,0.15)' : 'rgba(0,0,0,0.2)',
                  color: i === activeIdx ? '#8b5cf6' : 'var(--text-secondary)',
                  border: `1px solid ${i === activeIdx ? 'rgba(139,92,246,0.4)' : 'var(--border)'}`,
                  borderRadius: '6px',
                  cursor: 'pointer',
                  fontSize: '11px',
                  fontWeight: 600,
                  textAlign: 'left',
                  maxWidth: 320,
                }}>
                  Scenario {i + 1}: {t.task.length > 50 ? t.task.slice(0, 50) + '...' : t.task}
                </button>
              ))}
            </div>
          )}

          {/* Visual Decision Tree */}
          <div style={{ position: 'relative', paddingLeft: '40px' }}>
            {(activeTraj.steps || []).map((step, i) => {
              const isLast = i === (activeTraj.steps || []).length - 1
              const isError = !!step.error
              const color = isError ? '#ef4444' : isLast ? '#10b981' : '#06b6d4'

              return (
                <div key={i} style={{ position: 'relative', marginBottom: isLast ? 0 : '8px' }}>
                  {!isLast && (
                    <div style={{
                      position: 'absolute',
                      left: '-24px',
                      top: '28px',
                      width: '2px',
                      height: 'calc(100% - 8px)',
                      background: `linear-gradient(180deg, ${color}, ${color}40)`,
                    }} />
                  )}

                  <div style={{
                    position: 'absolute',
                    left: '-32px',
                    top: '12px',
                    width: '16px',
                    height: '16px',
                    borderRadius: '50%',
                    background: `${color}20`,
                    border: `2px solid ${color}`,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}>
                    <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: color }} />
                  </div>

                  <div style={{
                    background: 'rgba(0,0,0,0.2)',
                    border: `1px solid ${color}30`,
                    borderRadius: '10px',
                    padding: '14px 18px',
                    transition: 'all 0.2s ease',
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <span style={{
                          fontSize: '10px',
                          fontWeight: 700,
                          padding: '2px 8px',
                          borderRadius: '4px',
                          background: `${color}15`,
                          color: color,
                          textTransform: 'uppercase',
                          letterSpacing: '0.05em',
                        }}>
                          Step {step.step_number || i + 1}
                        </span>
                        <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-primary)' }}>
                          {step.action}
                        </span>
                      </div>
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'monospace' }}>
                        {step.latency_ms}ms
                      </span>
                    </div>

                    {step.parameters && Object.keys(step.parameters).length > 0 && (
                      <div style={{ marginBottom: '8px' }}>
                        <span style={{ fontSize: '10px', color: 'var(--text-muted)', fontWeight: 600 }}>INPUT</span>
                        <div style={{
                          marginTop: '4px',
                          padding: '8px 10px',
                          background: 'rgba(0,0,0,0.3)',
                          borderRadius: '6px',
                          fontSize: '11px',
                          fontFamily: 'monospace',
                          color: 'var(--accent-cyan)',
                          wordBreak: 'break-all',
                        }}>
                          {JSON.stringify(step.parameters)}
                        </div>
                      </div>
                    )}

                    {step.result && (
                      <div>
                        <span style={{ fontSize: '10px', color: 'var(--text-muted)', fontWeight: 600 }}>OUTPUT</span>
                        <div style={{
                          marginTop: '4px',
                          padding: '8px 10px',
                          background: 'rgba(16, 185, 129, 0.05)',
                          border: '1px solid rgba(16, 185, 129, 0.15)',
                          borderRadius: '6px',
                          fontSize: '11px',
                          fontFamily: 'monospace',
                          color: '#10b981',
                          wordBreak: 'break-all',
                          maxHeight: '160px',
                          overflow: 'auto',
                          whiteSpace: 'pre-wrap',
                        }}>
                          {typeof step.result === 'string' ? step.result : JSON.stringify(step.result, null, 2)}
                        </div>
                      </div>
                    )}

                    {step.error && (
                      <div style={{
                        marginTop: '8px',
                        padding: '8px 10px',
                        background: 'rgba(239, 68, 68, 0.08)',
                        border: '1px solid rgba(239, 68, 68, 0.2)',
                        borderRadius: '6px',
                        fontSize: '11px',
                        color: '#ef4444',
                      }}>
                        ⚠ {step.error}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
