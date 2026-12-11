// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../utils/api'
import ScoreBar from '../components/ScoreBar'

export default function RAGHealth() {
  const [data, setData] = useState([])
  const [runs, setRuns] = useState([])

  useEffect(() => {
    api.getRagHealth().then(setData).catch(() => {})
    api.listRuns({ limit: 100 }).then(r => setRuns(r.filter(x => x.system_type === 'rag'))).catch(() => {})
  }, [])

  return (
    <div>
      <h1 className="page-title">RAG Pipeline Health</h1>

      {/* RAG runs list */}
      {runs.length > 0 && (
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ fontSize: 14, color: '#687078', marginBottom: 8 }}>RAG Evaluation Runs</h3>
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

      {/* Metric breakdown */}
      {data.length > 0 ? data.map(entry => (
        <div key={entry.job_id} className="card" style={{ padding: 20, marginBottom: 16 }}>
          <h3 style={{ fontSize: 16, marginBottom: 4 }}>
            <Link to={`/runs/${entry.job_id}`} style={{ color: '#0073bb' }}>{entry.job_id}</Link>
            <span style={{ fontSize: 13, color: '#687078', marginLeft: 8 }}>{entry.system_id} — {new Date(entry.timestamp).toLocaleDateString()}</span>
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24, marginTop: 12 }}>
            <div>
              <h4 style={{ fontSize: 13, color: '#0073bb', marginBottom: 8 }}>Retrieval Quality</h4>
              {Object.entries(entry.retrieval_metrics || {}).map(([name, ms]) => (
                <div key={name} style={{ marginBottom: 8 }}><ScoreBar value={ms.mean} label={name} /></div>
              ))}
              {Object.keys(entry.retrieval_metrics || {}).length === 0 && <p style={{ color: '#687078', fontSize: 13 }}>No retrieval metrics</p>}
            </div>
            <div>
              <h4 style={{ fontSize: 13, color: '#ff9900', marginBottom: 8 }}>Generation Quality</h4>
              {Object.entries(entry.generation_metrics || {}).map(([name, ms]) => (
                <div key={name} style={{ marginBottom: 8 }}><ScoreBar value={ms.mean} label={name} /></div>
              ))}
              {Object.keys(entry.generation_metrics || {}).length === 0 && <p style={{ color: '#687078', fontSize: 13 }}>No generation metrics</p>}
            </div>
          </div>
        </div>
      )) : (
        <div className="empty-state"><h3>No RAG evaluations yet</h3><p>Run a RAG evaluation to see retrieval vs generation health.</p></div>
      )}
    </div>
  )
}
