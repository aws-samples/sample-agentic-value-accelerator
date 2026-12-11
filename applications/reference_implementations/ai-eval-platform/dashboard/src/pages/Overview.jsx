// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../utils/api'
import { getConfig } from '../utils/config'
import MetricCard from '../components/MetricCard'
import StatusBadge from '../components/StatusBadge'

export default function Overview() {
  const [stats, setStats] = useState(null)
  const [error, setError] = useState(null)
  const region = getConfig().region || 'us-west-2'
  const cw = (frag) => `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#${frag}`

  useEffect(() => { api.getStats().then(setStats).catch(e => setError(e.message)) }, [])

  if (error) return <div className="empty-state"><h3>Error</h3><p>{error}</p></div>
  if (!stats) return <div className="empty-state"><h3>Loading...</h3></div>

  const passCount = (stats.recent_runs || []).filter(r => r.pass_fail === true).length
  const failCount = (stats.recent_runs || []).filter(r => r.pass_fail === false).length

  return (
    <div>
      <h1 className="page-title">Overview</h1>
      <div className="cards">
        <MetricCard label="Total Runs" value={stats.total_runs} />
        <MetricCard label="Recent Passed" value={passCount} color="#1b9e3e" />
        <MetricCard label="Recent Failed" value={failCount} color="#d13212" />
        <MetricCard label="Pass Rate" value={stats.total_runs > 0 ? `${Math.round((passCount / Math.max(passCount + failCount, 1)) * 100)}%` : '—'} />
      </div>

      <div className="card" style={{ padding: '10px 16px', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 10, background: '#f0f8ff', borderLeft: '4px solid #0073bb' }}>
        <span style={{ fontSize: 18 }}>🔗</span>
        <span>
          <strong>Observability</strong> —{' '}
          <a href={cw('gen-ai-observability/agent-core')} target="_blank" rel="noopener noreferrer" style={{ color: '#0073bb' }}>🤖 GenAI Observability →</a>
        </span>
      </div>

      <div className="card" style={{ padding: 12, marginBottom: 16 }}>
        <h3 style={{ fontSize: 14, color: '#687078', marginBottom: 8 }}>AWS Services</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, fontSize: 13 }}>
          <a href={`https://${region}.console.aws.amazon.com/bedrock/home?region=${region}#/guardrails`} target="_blank" rel="noopener noreferrer" style={{ color: '#0073bb' }}>🛡️ Bedrock Guardrails</a>
          <a href={cw('gen-ai-observability/agent-core/agents')} target="_blank" rel="noopener noreferrer" style={{ color: '#0073bb' }}>🤖 AgentCore Agents</a>
          <a href={cw('logsV2:log-groups$3FlogGroupNameFilter$3Daievaldemorunner')} target="_blank" rel="noopener noreferrer" style={{ color: '#0073bb' }}>📋 Runner Logs</a>
          <a href={cw('logsV2:log-groups/log-group/$252Faws$252Flambda$252Fai-eval-fsi-api')} target="_blank" rel="noopener noreferrer" style={{ color: '#0073bb' }}>📋 API Logs</a>
        </div>
      </div>

      <h2 style={{ fontSize: 18, marginBottom: 12 }}>Recent Runs</h2>
      <table>
        <thead><tr><th>Job ID</th><th>System</th><th>Type</th><th>Time</th><th>Status</th></tr></thead>
        <tbody>
          {(stats.recent_runs || []).map(r => (
            <tr key={r.job_id}>
              <td><Link to={`/runs/${r.job_id}`}>{r.job_id.slice(0, 16)}...</Link></td>
              <td>{r.system_id}</td>
              <td>{r.system_type}</td>
              <td>{new Date(r.timestamp).toLocaleString()}</td>
              <td><StatusBadge passed={r.pass_fail} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {(!stats.recent_runs || stats.recent_runs.length === 0) && (
        <div className="empty-state"><h3>No evaluation runs yet</h3><p>Run an evaluation to see results here.</p></div>
      )}
    </div>
  )
}
