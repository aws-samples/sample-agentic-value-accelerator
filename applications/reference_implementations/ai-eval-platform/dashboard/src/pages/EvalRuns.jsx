// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect, useMemo } from 'react'
import { api } from '../utils/api'
import { PhaseDetail, PHASE_INFO } from '../components/PhaseDetail'

/**
 * The single Eval Runs page.
 *
 * Two modes:
 *   1. Browse mode (default): Each pipeline run = one row with 7 phase pills.
 *      Click a pill to expand THAT phase's details inline. Zero navigation.
 *
 *   2. Compare mode: Toggle "Compare" → checkbox per pipeline. Pick 2+ →
 *      "Compare selected" panel renders the same phase rows side-by-side
 *      (one column per pipeline) so you can see model A vs model B at a
 *      glance, including identical metrics across both.
 */

const PHASE_ORDER = ['model', 'prompt', 'rag', 'agent', 'multi-agent', 'safety', 'authorization']

// =================================================================
// ObservabilityLinks — small icon strip for jumping to traces & logs
// =================================================================

const OBS_TARGETS = [
  { key: 'langfuse',        label: 'Langfuse',        tip: 'Per-call generation traces with token + cost detail' },
  { key: 'cloudwatch_genai',label: 'GenAI Obs.',      tip: 'CloudWatch GenAI Observability — Bedrock model usage' },
  { key: 'cloudwatch_logs', label: 'CW Logs',         tip: 'CloudWatch Logs Insights for the runner — scoped to this run window' },
]

function ObservabilityLinks({ obs, compact = true }) {
  if (!obs) return null
  return (
    <div style={{ display: 'inline-flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{
        fontSize: 9, fontWeight: 700, color: '#64748b',
        textTransform: 'uppercase', letterSpacing: '0.06em', marginRight: 2,
      }}>
        traces:
      </span>
      {OBS_TARGETS.map(t => {
        const url = obs[t.key]
        const enabled = !!url
        return (
          <a key={t.key}
            href={enabled ? url : undefined}
            target="_blank"
            rel="noopener noreferrer"
            title={enabled ? t.tip : `${t.label}: not available for this run`}
            onClick={(e) => { e.stopPropagation(); if (!enabled) e.preventDefault() }}
            style={{
              fontSize: 10, fontWeight: 600,
              padding: compact ? '2px 7px' : '4px 9px',
              borderRadius: 4,
              background: 'transparent',
              color: enabled ? '#cbd5e1' : '#475569',
              border: `1px solid ${enabled ? '#2a3555' : '#1e293b'}`,
              textDecoration: 'none',
              cursor: enabled ? 'pointer' : 'not-allowed',
              opacity: enabled ? 1 : 0.5,
              display: 'inline-flex', alignItems: 'center', gap: 3,
            }}>
            {t.label}
            {enabled && <span style={{ fontSize: 8, opacity: 0.6 }}>↗</span>}
          </a>
        )
      })}
    </div>
  )
}

export default function EvalRuns() {
  const [pipelines, setPipelines] = useState([])
  const [loadError, setLoadError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [expandedPipeline, setExpandedPipeline] = useState(null)   // pipeline_id
  const [expandedPhase, setExpandedPhase] = useState(null)         // {pipelineId, phaseType}
  const [compareMode, setCompareMode] = useState(false)
  const [selected, setSelected] = useState(new Set())              // pipeline_ids
  const [showComparison, setShowComparison] = useState(false)

  useEffect(() => {
    api.listPipelines(20)
      .then(d => { setPipelines(Array.isArray(d) ? d : []); setLoadError(null) })
      // Previously this swallowed the error and left the list empty, so a 500
      // from an oversized response was indistinguishable from "no runs yet".
      // A failed fetch and an empty result are different facts; say which.
      .catch(e => { setPipelines([]); setLoadError(e?.message || 'request failed') })
      .finally(() => setLoading(false))
  }, [])

  const toggleSelect = (id) => {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelected(next)
  }

  const togglePipeline = (id) => {
    if (compareMode) { toggleSelect(id); return }
    setExpandedPipeline(expandedPipeline === id ? null : id)
    setExpandedPhase(null)  // reset phase expansion when collapsing/switching
  }

  const togglePhase = (pipelineId, phaseType) => {
    const isOpen = expandedPhase?.pipelineId === pipelineId && expandedPhase?.phaseType === phaseType
    setExpandedPhase(isOpen ? null : { pipelineId, phaseType })
  }

  const compareSet = useMemo(() =>
    pipelines.filter(p => selected.has(p.pipeline_id)),
    [pipelines, selected]
  )

  if (loading) return <div className="empty-state"><h3>Loading evaluation runs...</h3></div>

  return (
    <div>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 14, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title" style={{ marginBottom: 4 }}>Eval Runs</h1>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
            Each row is one pipeline run, showing only the phases that run selected. Click any phase pill to expand its details inline — no navigation.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {compareMode ? (
            <>
              <span style={{ fontSize: 12, color: '#94a3b8' }}>{selected.size} selected</span>
              <button onClick={() => setShowComparison(true)} disabled={selected.size < 2}
                style={{
                  padding: '7px 14px', fontSize: 12, fontWeight: 600, borderRadius: 6,
                  background: selected.size >= 2 ? '#cbd5e1' : 'rgba(255,255,255,0.04)',
                  color: selected.size >= 2 ? '#0a0e1a' : '#64748b',
                  border: '1px solid ' + (selected.size >= 2 ? '#cbd5e1' : '#2a3555'),
                  cursor: selected.size >= 2 ? 'pointer' : 'not-allowed',
                }}>
                Compare selected →
              </button>
              <button onClick={() => { setCompareMode(false); setSelected(new Set()); setShowComparison(false) }}
                style={SECONDARY_BTN}>Cancel</button>
            </>
          ) : (
            <button onClick={() => { setCompareMode(true); setExpandedPipeline(null); setExpandedPhase(null) }}
              style={PRIMARY_BTN}>⇄ Compare runs</button>
          )}
        </div>
      </div>

      {/* Comparison panel — opens above the list when user clicks Compare selected */}
      {showComparison && compareSet.length >= 2 && (
        <ComparisonPanel pipelines={compareSet} onClose={() => setShowComparison(false)} />
      )}

      {/* Pipelines list */}
      {loadError ? (
        <div className="empty-state">
          <h3 style={{ color: '#f59e0b' }}>Could not load evaluation runs</h3>
          <p style={{ color: 'var(--text-muted)' }}>
            The runs API returned an error: <code>{loadError}</code>
          </p>
          <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>
            This is a failed request, not an empty history — existing results are unaffected.
          </p>
        </div>
      ) : pipelines.length === 0 ? (
        <div className="empty-state">
          <h3>No pipeline runs yet</h3>
          <p style={{ color: 'var(--text-muted)' }}>Run the eval pipeline from the Live Pipeline page to see results here.</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {pipelines.map(p => (
            <PipelineCard
              key={p.pipeline_id}
              pipeline={p}
              expanded={expandedPipeline === p.pipeline_id && !compareMode}
              expandedPhase={expandedPhase}
              compareMode={compareMode}
              isSelected={selected.has(p.pipeline_id)}
              onToggle={() => togglePipeline(p.pipeline_id)}
              onTogglePhase={(phaseType) => togglePhase(p.pipeline_id, phaseType)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

const PRIMARY_BTN = {
  padding: '7px 14px', fontSize: 12, fontWeight: 600, borderRadius: 6,
  background: 'rgba(255,255,255,0.04)', color: '#cbd5e1',
  border: '1px solid #2a3555', cursor: 'pointer',
}
const SECONDARY_BTN = {
  padding: '7px 14px', fontSize: 12, fontWeight: 600, borderRadius: 6,
  background: 'transparent', color: '#94a3b8',
  border: '1px solid #2a3555', cursor: 'pointer',
}

// =================================================================
// Pipeline card — one row per run
// =================================================================

function PipelineCard({ pipeline, expanded, expandedPhase, compareMode, isSelected, onToggle, onTogglePhase }) {
  // Sort phases in canonical order (model, prompt, rag, agent, multi-agent, safety).
  // system_type is normalized because phase 5 rows use 'multi_agent' on the local
  // fallback path and 'multi-agent' on the telemetry path.
  const phasesByType = {}
  pipeline.phases.forEach(p => {
    phasesByType[String(p.system_type || '').replace(/_/g, '-')] = p
  })
  const orderedPhases = PHASE_ORDER.map(t => phasesByType[t]).filter(Boolean)

  // Which phases this run set out to do. Rows written before phase selection
  // existed carry no selection, so fall back to all seven and keep rendering
  // them as before rather than retroactively claiming a run was narrower.
  const selectedTypes = (pipeline.phases_selected || []).length
    ? pipeline.phases_selected.map(t => String(t).replace(/_/g, '-'))
    : PHASE_ORDER
  // A phase that was never selected is simply not part of this run and is not
  // drawn. Previously every card rendered all seven pills, so a two-phase run
  // showed a "Prompt" pill it had never run — indistinguishable, at a glance,
  // from a prompt phase that was included.
  const visibleTypes = PHASE_ORDER.filter(t => selectedTypes.includes(t) || phasesByType[t])
  const isSubset = visibleTypes.length < PHASE_ORDER.length

  // Selected but no row written — the phase was asked for and produced nothing.
  const missingTypes = selectedTypes.filter(t => !phasesByType[t])
  // A run is only clean if every phase present passed AND nothing is missing.
  // Comparing passed to phase_count alone would call a run green when a selected
  // phase never reported, which is the one thing this view must not do.
  const allOk = pipeline.passed === pipeline.phase_count && missingTypes.length === 0
  // Quiet borders. Status only shows in pill text + the small badge.
  const headerColor = allOk
    ? 'rgba(16,185,129,0.4)'
    : (pipeline.failed > 0 || missingTypes.length > 0) ? 'rgba(239,68,68,0.4)' : '#2a3555'

  return (
    <div className="card" style={{
      padding: 0,
      borderLeft: `2px solid ${headerColor}`,
      background: isSelected ? 'rgba(255,255,255,0.03)' : 'var(--bg-card)',
      border: isSelected ? '1px solid #3a4863' : '1px solid var(--border)',
      borderLeftWidth: 2,
    }}>
      {/* Header row */}
      <div onClick={onToggle} style={{
        padding: '14px 18px',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        gap: 14,
        flexWrap: 'wrap',
      }}>
        {compareMode && (
          <input type="checkbox" checked={isSelected} readOnly
            style={{ width: 16, height: 16, cursor: 'pointer', accentColor: '#94a3b8' }} />
        )}

        <div style={{ flex: '1 1 280px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>
              {new Date(pipeline.ended_at).toLocaleString()}
            </span>
            {pipeline.model_id && (
              <span title="Model under test" style={{
                padding: '2px 8px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                background: 'rgba(255,255,255,0.04)', color: '#cbd5e1',
                border: '1px solid #2a3555', fontFamily: 'monospace',
              }}>
                {pipeline.model_id}
              </span>
            )}
            {/* Who graded the judge metrics. A judge score is uninterpretable
                without this, and self-judged runs are flagged because their judge
                scores cannot be compared against another model's. */}
            {pipeline.judge_model ? (
              <span title={pipeline.judge_is_self
                ? 'Judged by the model under test — these judge scores are not comparable across models'
                : 'Independent LLM judge, held constant across models'}
                style={{
                  padding: '2px 8px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                  fontFamily: 'monospace',
                  background: pipeline.judge_is_self ? 'rgba(245,158,11,0.10)' : 'rgba(255,255,255,0.02)',
                  color: pipeline.judge_is_self ? '#f59e0b' : '#94a3b8',
                  border: `1px solid ${pipeline.judge_is_self ? 'rgba(245,158,11,0.35)' : '#2a3555'}`,
                }}>
                {pipeline.judge_is_self ? '⚠ ' : ''}judge: {pipeline.judge_model}
              </span>
            ) : (
              <span title="This run predates the judge being separated from the model under test, so the model graded itself."
                style={{
                  padding: '2px 8px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                  background: 'rgba(245,158,11,0.08)', color: '#f59e0b',
                  border: '1px solid rgba(245,158,11,0.3)', fontFamily: 'monospace',
                }}>
                ⚠ self-judged
              </span>
            )}
            <span style={{
              fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4,
              background: 'transparent',
              color: allOk ? '#10b981' : pipeline.failed > 0 ? '#f59e0b' : '#94a3b8',
              border: `1px solid ${allOk ? 'rgba(16,185,129,0.4)' : pipeline.failed > 0 ? 'rgba(245,158,11,0.4)' : '#2a3555'}`,
            }}>
              {pipeline.passed}/{pipeline.phase_count} passed
            </span>
            {pipeline.is_orphan && (
              <span style={{ fontSize: 10, color: '#64748b', fontStyle: 'italic' }}>(legacy run, grouped by time)</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11, color: '#64748b', fontFamily: 'monospace' }}>
              trace_id: {pipeline.trace_id || '(none)'}
            </span>
            <ObservabilityLinks obs={pipeline.observability} />
          </div>
        </div>

        {/* Phase pills — clickable. Quiet by default, pass/fail icon supplies the status.
            Only the phases this run selected are drawn. */}
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
          {isSubset && (
            <span title={`This run selected ${visibleTypes.length} of ${PHASE_ORDER.length} phases`}
              style={{
                padding: '3px 7px', borderRadius: 4, fontSize: 9, fontWeight: 700,
                color: '#06b6d4', background: 'rgba(6,182,212,0.10)',
                border: '1px solid rgba(6,182,212,0.3)', letterSpacing: '0.04em',
              }}>
              {visibleTypes.length === 1 ? '1 PHASE' : `${visibleTypes.length}/${PHASE_ORDER.length} PHASES`}
            </span>
          )}
          {visibleTypes.map(phaseType => {
            const ph = phasesByType[phaseType]
            const info = PHASE_INFO[phaseType]
            if (!ph) {
              // Selected but produced no result. This is not "not run" — it was
              // asked for and nothing came back, which is a problem, so it is
              // shown as one rather than as a quiet dashed placeholder.
              return (
                <div key={phaseType} title={`${info.label} — selected but produced no result`}
                  style={{
                    padding: '4px 8px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                    background: 'rgba(245,158,11,0.08)', color: '#f59e0b',
                    border: '1px solid rgba(245,158,11,0.35)',
                  }}>
                  ⚠ {info.icon} {info.label.split(' ')[0]}
                </div>
              )
            }
            const isPhaseExpanded = expandedPhase?.pipelineId === pipeline.pipeline_id && expandedPhase?.phaseType === phaseType
            const statusColor = ph.pass_fail ? '#10b981' : ph.pass_fail === false ? '#ef4444' : '#94a3b8'
            return (
              <button key={phaseType}
                onClick={(e) => {
                  e.stopPropagation()
                  if (compareMode) return
                  if (!expanded) onToggle()
                  onTogglePhase(phaseType)
                }}
                title={info.label}
                style={{
                  padding: '4px 10px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                  background: isPhaseExpanded ? 'rgba(255,255,255,0.05)' : 'transparent',
                  color: '#cbd5e1',
                  border: `1px solid ${isPhaseExpanded ? '#3a4863' : '#2a3555'}`,
                  cursor: compareMode ? 'default' : 'pointer',
                  display: 'inline-flex', alignItems: 'center', gap: 5,
                }}>
                <span style={{ color: statusColor, fontWeight: 700 }}>{ph.pass_fail ? '✓' : '✗'}</span>
                <span style={{ color: '#64748b' }}>{info.icon}</span>
                {info.label.split(' ')[0]}
              </button>
            )
          })}
        </div>

        <div style={{ fontSize: 14, color: '#64748b' }}>
          {expanded ? '▾' : '▸'}
        </div>
      </div>

      {/* Expanded phase detail (shown when ANY phase pill is clicked) */}
      {expandedPhase?.pipelineId === pipeline.pipeline_id && !compareMode && (
        <ExpandedPhase phase={phasesByType[expandedPhase.phaseType]} />
      )}

      {/* Pipeline-level expand: show summary of all phase metrics */}
      {expanded && !expandedPhase && !compareMode && (
        <div style={{ borderTop: '1px solid #1e293b', padding: '12px 18px' }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>
            Click any phase pill above to drill into its details
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
            {orderedPhases.map(ph => (
              <PhaseSummaryCard key={ph.system_type} phase={ph} onClick={() => onTogglePhase(ph.system_type)} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function PhaseSummaryCard({ phase, onClick }) {
  const info = PHASE_INFO[phase.system_type] || {}
  const statusColor = phase.pass_fail ? '#10b981' : phase.pass_fail === false ? '#ef4444' : '#94a3b8'

  // Group metrics by tool prefix (the part before the "/" in "MetricCalculator/bleu").
  // This way users see which tool produced which score — Promptfoo, RAGAS, LLM-as-Judge etc.
  const metrics = phase.metric_scores || []
  const byTool = {}
  metrics.forEach(m => {
    const [tool, ...rest] = (m.name || '').split('/')
    const metricName = rest.join('/') || tool
    const toolKey = rest.length > 0 ? tool : '(other)'
    if (!byTool[toolKey]) byTool[toolKey] = []
    byTool[toolKey].push({ name: metricName, mean: m.mean })
  })

  const fmt = (v) => {
    if (typeof v !== 'number') return '—'
    if (Number.isInteger(v) && Math.abs(v) >= 10) return v.toLocaleString()
    return v.toFixed(3)
  }

  return (
    <div onClick={onClick}
      style={{
        background: 'var(--bg-card)', border: '1px solid #1e293b', borderRadius: 6,
        padding: 10, cursor: 'pointer', transition: 'border-color 0.15s, background 0.15s',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.borderColor = '#3a4863' }}
      onMouseLeave={(e) => { e.currentTarget.style.borderColor = '#1e293b' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)' }}>
          <span style={{ color: '#64748b', marginRight: 4 }}>{info.icon}</span>
          {info.label}
        </span>
        <span style={{ fontSize: 10, fontWeight: 700, color: statusColor }}>{phase.pass_fail ? '✓' : '✗'}</span>
      </div>
      {Object.keys(byTool).length === 0 ? (
        <div style={{ fontSize: 10, color: '#64748b', fontStyle: 'italic' }}>No metrics emitted</div>
      ) : (
        Object.entries(byTool).map(([tool, items]) => (
          <div key={tool} style={{ marginTop: 4 }}>
            <div style={{
              fontSize: 9, fontWeight: 700, color: '#64748b',
              textTransform: 'uppercase', letterSpacing: '0.06em',
              borderBottom: '1px solid #1e293b',
              paddingBottom: 1, marginBottom: 2,
            }}>
              {tool}
            </div>
            {items.map((m, i) => (
              <div key={i} style={{
                fontSize: 10, color: '#94a3b8',
                display: 'flex', justifyContent: 'space-between', padding: '1px 0',
              }}>
                <span style={{ fontFamily: 'monospace' }}>{m.name}</span>
                <code style={{ color: '#cbd5e1', fontWeight: 600 }}>{fmt(m.mean)}</code>
              </div>
            ))}
          </div>
        ))
      )}
    </div>
  )
}

function ExpandedPhase({ phase }) {
  // The list response summarizes each phase's config — anything over ~2 KB is
  // replaced by a name in config._omitted — because shipping every phase's
  // per-scenario evidence for 20 pipelines exceeded Lambda's response limit and
  // made this whole tab render empty. Fetch the full row on expand.
  const [full, setFull] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const jobId = phase?.job_id
  const needsDetail = Boolean(phase?.config?._omitted?.length)

  useEffect(() => {
    setFull(null)
    setLoadError(null)
    if (!jobId || !needsDetail) return
    let active = true
    api.getRun(jobId)
      .then(d => { if (active) setFull(d) })
      .catch(e => { if (active) setLoadError(e?.message || 'could not load phase detail') })
    return () => { active = false }
  }, [jobId, needsDetail])

  if (!phase) return null
  const info = PHASE_INFO[phase.system_type] || {}
  // Prefer the fetched row; fall back to the summary so the metrics still show.
  const detailPhase = full ? { ...phase, ...full } : phase
  return (
    <div style={{ borderTop: '1px solid #1e293b', padding: '14px 18px', background: 'rgba(255,255,255,0.015)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>
          <span style={{ color: '#64748b', marginRight: 6 }}>{info.icon}</span>
          {info.label}
        </span>
        <code style={{ fontSize: 10, color: '#64748b', background: 'transparent', padding: 0 }}>{phase.job_id}</code>
        <span style={{
          fontSize: 10, fontWeight: 700,
          color: phase.pass_fail ? '#10b981' : '#ef4444',
        }}>
          {phase.pass_fail ? '✓ PASSED' : '✗ FAILED'}
        </span>
      </div>
      <div style={{ fontSize: 12, color: '#94a3b8', marginBottom: 12, fontStyle: 'italic' }}>{info.purpose}</div>
      {needsDetail && !full && !loadError && (
        <div style={{ fontSize: 11, color: '#64748b', marginBottom: 10 }}>Loading phase detail…</div>
      )}
      {loadError && (
        // Say so rather than rendering the summary as if it were the whole
        // record — a partially loaded phase must not look like a complete one.
        <div style={{ fontSize: 11, color: '#f59e0b', marginBottom: 10 }}>
          Could not load full detail for this phase ({loadError}). Showing summary metrics only.
        </div>
      )}
      <PhaseDetail phase={detailPhase} />
    </div>
  )
}

// =================================================================
// Comparison panel — side by side for 2+ pipelines
// =================================================================

function ComparisonPanel({ pipelines, onClose }) {
  // Per-phase rows. For each phase, show metrics of all selected pipelines side by side.
  return (
    <div className="card" style={{ padding: 18, marginBottom: 16, border: '1px solid #2a3555' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 16, color: 'var(--text-primary)' }}>Comparison — {pipelines.length} pipeline runs</h3>
          <p style={{ margin: '4px 0 0', fontSize: 12, color: '#94a3b8' }}>
            Side-by-side metrics for every phase at least one of these runs covered.
            Runs may have selected different phases. Best score per metric is highlighted.
          </p>
        </div>
        <button onClick={onClose} style={SECONDARY_BTN}>Close ×</button>
      </div>

      {/* Pipeline header row */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: `200px repeat(${pipelines.length}, 1fr)`,
        gap: 8,
        marginBottom: 8,
        paddingBottom: 8,
        borderBottom: '1px solid #2a3555',
      }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Phase / Metric</div>
        {pipelines.map(p => (
          <div key={p.pipeline_id} style={{
            padding: '6px 10px', background: 'rgba(255,255,255,0.02)', borderRadius: 4,
            border: '1px solid #1e293b',
          }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>{p.model_id || '(no model)'}</div>
            <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>
              {new Date(p.ended_at).toLocaleString()}
            </div>
            <div style={{ fontSize: 10, color: p.passed === p.phase_count ? '#10b981' : '#f59e0b', marginTop: 2 }}>
              {p.passed}/{p.phase_count} phases passed
            </div>
            {p.observability && (
              <div style={{ marginTop: 4 }}>
                <ObservabilityLinks obs={p.observability} />
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Per-phase rows. Only phases at least one of these runs covered. */}
      {PHASE_ORDER.map(phaseType => {
        const norm = t => String(t || '').replace(/_/g, '-')
        const phases = pipelines.map(p => p.phases.find(ph => norm(ph.system_type) === phaseType))
        if (phases.every(p => !p)) return null
        // Whether each run ASKED for this phase, so "didn't run it" and "ran it and
        // got nothing" can be told apart in the cells below.
        const wasSelected = pipelines.map(p => {
          const sel = (p.phases_selected || []).map(norm)
          return sel.length === 0 || sel.includes(phaseType)
        })
        const info = PHASE_INFO[phaseType]

        // Build the union set of metric names across these pipelines for this phase
        const metricNames = new Set()
        phases.forEach(ph => (ph?.metric_scores || []).forEach(m => metricNames.add(m.name)))
        const sortedMetrics = [...metricNames].sort()

        return (
          <div key={phaseType} style={{ marginBottom: 14 }}>
            <div style={{
              display: 'grid',
              gridTemplateColumns: `200px repeat(${pipelines.length}, 1fr)`,
              gap: 8,
              alignItems: 'center',
              marginBottom: 6,
              padding: '8px 10px', background: 'rgba(255,255,255,0.02)', borderRadius: 4,
              borderLeft: '2px solid #2a3555',
            }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)' }}>
                <span style={{ color: '#64748b', marginRight: 6 }}>{info.icon}</span>
                {info.label}
              </div>
              {phases.map((ph, i) => (
                <div key={i} style={{ fontSize: 11 }}>
                  {ph ? (
                    <span style={{ color: ph.pass_fail ? '#10b981' : '#ef4444', fontWeight: 700 }}>
                      {ph.pass_fail ? '✓ PASS' : '✗ FAIL'}
                    </span>
                  ) : wasSelected[i] ? (
                    // Asked for, nothing came back. Not the same as not selecting it.
                    <span style={{ color: '#f59e0b', fontWeight: 700 }} title="selected but produced no result">
                      ⚠ no result
                    </span>
                  ) : (
                    <span style={{ color: '#475569' }} title="not selected for this run">not selected</span>
                  )}
                </div>
              ))}
            </div>

            {sortedMetrics.map(mname => {
              const values = phases.map(ph => (ph?.metric_scores || []).find(m => m.name === mname)?.mean)
              const numericValues = values.filter(v => typeof v === 'number')
              const max = numericValues.length > 0 ? Math.max(...numericValues) : null
              const min = numericValues.length > 0 ? Math.min(...numericValues) : null
              const allEqual = numericValues.length > 1 && max === min
              return (
                <div key={mname} style={{
                  display: 'grid',
                  gridTemplateColumns: `200px repeat(${pipelines.length}, 1fr)`,
                  gap: 8,
                  padding: '4px 10px',
                  fontSize: 12,
                }}>
                  <div style={{ color: '#94a3b8', fontFamily: 'monospace', fontSize: 11, paddingLeft: 8 }}>
                    {mname}
                  </div>
                  {values.map((v, i) => {
                    const isBest = !allEqual && typeof v === 'number' && v === max && numericValues.length > 1
                    return (
                      <div key={i} style={{
                        fontFamily: 'monospace',
                        color: isBest ? '#10b981' : (typeof v === 'number' ? 'var(--text-primary)' : '#475569'),
                        fontWeight: isBest ? 700 : 500,
                      }}>
                        {typeof v === 'number' ? (v <= 1 ? v.toFixed(4) : v.toLocaleString()) : '—'}
                        {isBest && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 600 }}>best</span>}
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
