// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import PipelineView from '../components/PipelineView'
import { usePipelineState } from '../hooks/usePipelineState'
import { api } from '../utils/api'

const phaseNames = {
  model: 'Model', prompt: 'Prompt', rag: 'RAG', agent: 'Agent',
  'multi-agent': 'Multi-Agent', multi_agent: 'Multi-Agent',
  safety: 'Safety', authorization: 'Authorization',
}

// Attach the run's phase selection to the group, so the count below is measured
// against the phases that were requested rather than a hardcoded seven.
function withSelection(group) {
  const sel = group.phases.map(p => p.phases_selected).find(s => Array.isArray(s) && s.length > 0)
  return { ...group, phases_selected: sel || null, phases_selected_count: sel ? sel.length : null }
}

function groupRunsIntoPipelines(runs) {
  // Group by trace_id — every phase of a run stamps the same one, which is what
  // makes a run a run. The previous version grouped anything within 15 minutes
  // of the previous row, which was survivable when a full pipeline took ~5
  // minutes and you ran one at a time. With phase selection a two-phase run
  // takes ~25s, so several runs land inside one window and were merged into a
  // single fake "run" showing phases from all of them.
  //
  // Rows with no trace_id (older runs) keep the time-window behaviour, since
  // there is nothing else to group them by.
  if (!runs.length) return []

  const sorted = [...runs].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
  const byTrace = new Map()
  const untraced = []

  for (const r of sorted) {
    const tid = r.trace_id
    if (!tid) { untraced.push(r); continue }
    if (!byTrace.has(tid)) byTrace.set(tid, [])
    byTrace.get(tid).push(r)
  }

  const pipelines = [...byTrace.values()].map(phases => ({
    startTime: phases[phases.length - 1].timestamp,  // sorted desc, so last is earliest
    phases,
  }))

  let current = null
  for (const r of untraced) {
    const prev = current && new Date(current.phases[current.phases.length - 1].timestamp).getTime()
    if (current && prev - new Date(r.timestamp).getTime() < 15 * 60 * 1000) {
      current.phases.push(r)
    } else {
      if (current) pipelines.push(current)
      current = { startTime: r.timestamp, phases: [r] }
    }
  }
  if (current) pipelines.push(current)

  return pipelines
    .sort((a, b) => new Date(b.startTime) - new Date(a.startTime))
    .map(withSelection)
}

export default function Pipeline() {
  const { isRunning } = usePipelineState()
  const [pipelineHistory, setPipelineHistory] = useState([])
  const [historyOpen, setHistoryOpen] = useState(true)

  // Load history from DynamoDB on mount
  useEffect(() => {
    api.listRuns({ limit: 100 }).then(runs => {
      const pipelines = groupRunsIntoPipelines(runs)
      setPipelineHistory(pipelines)
    }).catch(() => {})
  }, [isRunning]) // Refresh when pipeline stops running

  return (
    <div style={{ 
      height: 'calc(100vh - 56px)', 
      display: 'flex', 
      flexDirection: 'column',
      margin: '-28px -32px',
    }}>
      {/* Pipeline Header */}
      <div style={{
        padding: '16px 28px',
        borderBottom: '1px solid #2a3555',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexShrink: 0,
        background: '#111827',
      }}>
        <div>
          <h1 style={{ fontSize: '18px', fontWeight: 700, letterSpacing: '-0.02em', color: '#f1f5f9' }}>
            Evaluation Pipeline
          </h1>
          <p style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
            7-Phase Comprehensive Evaluation · Real-time execution
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <span style={{ fontSize: '11px', color: '#64748b', fontFamily: 'monospace' }}>
            {pipelineHistory.length} pipeline run{pipelineHistory.length !== 1 ? 's' : ''}
          </span>
          <div style={{
            display: 'flex', alignItems: 'center', gap: '8px',
            padding: '6px 12px',
            background: isRunning ? 'rgba(6, 182, 212, 0.08)' : 'rgba(16, 185, 129, 0.08)',
            border: `1px solid ${isRunning ? 'rgba(6, 182, 212, 0.25)' : 'rgba(16, 185, 129, 0.25)'}`,
            borderRadius: '20px',
          }}>
            <div style={{ width: '7px', height: '7px', borderRadius: '50%', background: isRunning ? '#06b6d4' : '#10b981', animation: 'pulse-glow 2s infinite' }} />
            <span style={{ fontSize: '11px', color: isRunning ? '#06b6d4' : '#10b981', fontWeight: 600 }}>
              {isRunning ? 'Running' : 'Pipeline Ready'}
            </span>
          </div>
        </div>
      </div>

      {/* Pipeline Canvas */}
      <div style={{ flex: 1, position: 'relative', minHeight: 0 }}>
        <PipelineView />
      </div>

      {/* Run History from DynamoDB */}
      <div style={{ borderTop: '1px solid #2a3555', background: '#0a0e14', flexShrink: 0 }}>
        <div onClick={() => setHistoryOpen(!historyOpen)} style={{
          padding: '6px 16px', cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        }}>
          <span style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            {historyOpen ? '▼' : '▲'} Pipeline History ({pipelineHistory.length} runs)
          </span>
        </div>
        {historyOpen && (
          <div style={{ maxHeight: '150px', overflow: 'auto', padding: '0 16px 8px' }}>
            {pipelineHistory.length === 0 && (
              <p style={{ color: '#374151', fontSize: '11px', padding: '4px 0' }}>No pipeline runs yet.</p>
            )}
            {pipelineHistory.map((pipeline, i) => {
              const phases = pipeline.phases
              const allPassed = phases.every(p => p.pass_fail !== false)
              const failedCount = phases.filter(p => p.pass_fail === false).length
              const time = new Date(pipeline.startTime).toLocaleString()
              const phaseTypes = phases.map(p => phaseNames[p.system_type] || p.system_type)

              return (
                <div key={i} style={{
                  display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 0',
                  borderBottom: i < pipelineHistory.length - 1 ? '1px solid #1e293b' : 'none',
                }}>
                  {/* Status */}
                  <span style={{
                    fontSize: '10px', fontWeight: 700, minWidth: '70px',
                    color: allPassed ? '#10b981' : '#f59e0b',
                  }}>
                    {allPassed ? '✓ PASSED' : `⚠ ${failedCount} FAILED`}
                  </span>
                  {/* Time */}
                  <span style={{ fontSize: '10px', color: '#64748b', fontFamily: 'monospace', minWidth: '140px' }}>
                    {time}
                  </span>
                  {/* Phases completed, counted against what the run actually
                      selected. A deliberate 3-phase run is not a 7-phase run
                      that lost four phases. Runs recorded before phase
                      selection carry no selection, so show a plain count. */}
                  <span style={{ fontSize: '10px', color: '#4b5563', minWidth: '90px' }}
                    title={pipeline.phases_selected ? `Selected: ${pipeline.phases_selected.join(', ')}` : undefined}>
                    {pipeline.phases_selected_count
                      ? `${phases.length}/${pipeline.phases_selected_count} phases`
                      : `${phases.length} phase${phases.length === 1 ? '' : 's'}`}
                  </span>
                  {/* Phase dots */}
                  <div style={{ display: 'flex', gap: '3px' }}>
                    {phases.map((p, j) => (
                      <div key={j} title={`${phaseNames[p.system_type] || p.system_type}: ${p.pass_fail === false ? 'FAIL' : 'PASS'}`} style={{
                        width: '8px', height: '8px', borderRadius: '50%',
                        background: p.pass_fail === false ? '#f59e0b' : '#10b981',
                      }} />
                    ))}
                    {/* Gray dots for missing phases */}
                    {Array.from({ length: Math.max(0, 6 - phases.length) }).map((_, j) => (
                      <div key={`empty-${j}`} style={{
                        width: '8px', height: '8px', borderRadius: '50%', background: '#374151',
                      }} />
                    ))}
                  </div>
                  {/* Phase names */}
                  <span style={{ fontSize: '9px', color: '#4b5563', fontFamily: 'monospace' }}>
                    {phaseTypes.join(' → ')}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
