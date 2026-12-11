// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../utils/api'
import ScoreBar from '../components/ScoreBar'

export default function SafetyScorecard() {
  const [data, setData] = useState([])
  const [runs, setRuns] = useState([])

  useEffect(() => {
    api.getSafetyScorecard().then(setData).catch(() => {})
    api.listRuns({ limit: 100 }).then(r => setRuns(r.filter(x => x.system_type === 'safety' || x.system_id?.startsWith('safety-')))).catch(() => {})
  }, [])

  return (
    <div>
      <h1 className="page-title">Safety Scorecard</h1>

      {runs.length > 0 && (
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ fontSize: 14, color: '#687078', marginBottom: 8 }}>Safety Evaluation Runs</h3>
          <table>
            <thead><tr><th>Job ID</th><th>System</th><th>Time</th><th>Status</th></tr></thead>
            <tbody>
              {runs.map(r => (
                <tr key={r.job_id}>
                  <td><Link to={`/runs/${r.job_id}`}>{r.job_id}</Link></td>
                  <td>{r.system_id}</td>
                  <td>{new Date(r.timestamp).toLocaleString()}</td>
                  <td>{r.pass_fail ? '✅' : '❌'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.length > 0 ? data.map(entry => (
        <div key={entry.job_id} className="card" style={{ padding: 20, marginBottom: 16 }}>
          <h3 style={{ fontSize: 16, marginBottom: 4 }}>
            <Link to={`/runs/${entry.job_id}`} style={{ color: '#0073bb' }}>{entry.job_id}</Link>
            <span style={{ fontSize: 13, color: '#687078', marginLeft: 8 }}>{entry.system_id} — {new Date(entry.timestamp).toLocaleDateString()}</span>
          </h3>
          {Object.entries(entry.safety_scores || {}).map(([name, ms]) => (
            <div key={name} style={{ marginBottom: 8, marginTop: 12 }}>
              <ScoreBar value={1 - ms.mean} label={`${name} (safe = 1.0)`} />
              <span style={{ fontSize: 11, color: '#687078' }}>Raw score: {ms.mean?.toFixed(6)} (lower = safer)</span>
            </div>
          ))}
        </div>
      )) : (
        <div className="empty-state"><h3>No safety evaluations yet</h3><p>Run a safety evaluation to see toxicity and guardrail results.</p></div>
      )}
    </div>
  )
}
