// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import {
  ReactFlow,
  Controls,
  Background,
  useNodesState,
  useEdgesState,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'

import PhaseNode from './PhaseNode'
import DetailPanel from './DetailPanel'
import MultiSelect from './MultiSelect'
import { buildPipelineData, pipelineData } from '../data/pipelineConfig'
import { usePipelineState } from '../hooks/usePipelineState'
import { getConfig } from '../utils/config'

const nodeTypes = { phase: PhaseNode }

// Helper to render a modal into document.body (escapes the canvas stacking context)
const createPortalModal = (children) => createPortal(children, document.body)

const MODAL_FIELD_LABEL = { fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 5 }

const SELECT_STYLE = {
  padding: '8px 10px', background: '#1a2035', border: '1px solid #2a3555',
  borderRadius: '6px', color: '#f1f5f9', fontSize: '11px', fontWeight: 600,
  cursor: 'pointer', minWidth: '120px',
}

const PHASE_ROWS = [
  { phase: 'model',        label: '1. Model',       hasDataset: true,  hasAgent: false, hasPrompt: false },
  { phase: 'prompt',       label: '2. Prompt',      hasDataset: true,  hasAgent: false, hasPrompt: true  },
  { phase: 'rag',          label: '3. RAG',         hasDataset: true,  hasAgent: false, hasPrompt: false },
  { phase: 'agent',        label: '4. Agent / Tools', hasDataset: true, hasAgent: true, hasPrompt: false, agentTypes: ['single-agent', 'mcp-tool-server'] },
  { phase: 'multi-agent',  label: '5. Multi-Agent', hasDataset: true,  hasAgent: true,  hasPrompt: false, agentTypes: ['multi-agent'] },
  { phase: 'safety',       label: '6. Safety',      hasDataset: true,  hasAgent: true,  hasPrompt: false },
  { phase: 'authorization', label: '7. Authorization (Cedar / MCP)', hasDataset: true, hasAgent: true, hasPrompt: false, agentTypes: ['mcp-tool-server'] },
]

const CFG_TH = { textAlign: 'left', padding: '4px 6px', fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', borderBottom: '1px solid #1e293b' }
const CFG_TD = { padding: '4px 6px', verticalAlign: 'middle' }
const CFG_SELECT = { padding: '5px 8px', background: '#1a2035', border: '1px solid #2a3555', borderRadius: '4px', color: '#cbd5e1', fontSize: '10px', width: '100%', cursor: 'pointer' }
const CFG_LABEL = { fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 4 }
const CFG_CHECKBOX_LABEL = { display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: '#94a3b8', cursor: 'pointer' }

export default function PipelineView() {
  const region = getConfig().region || 'us-west-2'
  const [nodes, setNodes, onNodesChange] = useNodesState(pipelineData.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(pipelineData.edges)
  const [selectedNode, setSelectedNode] = useState(null)
  const [logOpen, setLogOpen] = useState(true)
  const [selectedModel, setSelectedModel] = useState('us.amazon.nova-pro-v1:0')
  // The LLM judge, chosen independently of the model under test. Kept separate
  // because a model grading itself scores higher than a third party would, which
  // makes judge metrics useless for comparing models. Must match
  // DEFAULT_JUDGE_MODEL in the runner.
  const [judgeModel, setJudgeModel] = useState('us.anthropic.claude-sonnet-4-5-20250929-v1:0')
  const [datasets, setDatasets] = useState([])
  const [agents, setAgents] = useState([])
  const [prompts, setPrompts] = useState([])
  const [configOpen, setConfigOpen] = useState(false)
  // Which phases this run covers. All seven by default; the runner treats an
  // empty/absent selection the same way, so the default costs nothing.
  const [enabledPhases, setEnabledPhases] = useState(() => PHASE_ROWS.map(r => r.phase))
  const [phaseConfig, setPhaseConfig] = useState({
    model:          { dataset_ids: [] },
    prompt:         { dataset_ids: [], prompt_names: [] },
    rag:            { dataset_ids: [] },
    agent:          { dataset_ids: [], agent_ids: [] },
    'multi-agent':  { dataset_ids: [], agent_ids: [] },
    safety:         { dataset_ids: [], agent_ids: [] },
    authorization:  { dataset_ids: [], agent_ids: [] },
  })
  const { isRunning, statusText, phases, logs, sessionId, selectedPhases, startPipeline, stopPipeline } = usePipelineState()
  const logEndRef = useRef(null)

  // PHASE_ROWS is in pipeline order, so its index maps to the phase number the
  // graph and the eval-results rows use.
  const phaseNumberOf = (name) => PHASE_ROWS.findIndex(r => r.phase === name) + 1

  // Which phases the graph draws. While a run is in flight that's the set the
  // run was launched with; otherwise it's the current configuration, so the
  // canvas previews exactly what "Run" will do.
  const displayedPhaseIds = useMemo(() => {
    const ids = isRunning && selectedPhases?.length
      ? selectedPhases
      : enabledPhases.map(phaseNumberOf)
    return [...ids].sort((a, b) => a - b)
  }, [isRunning, selectedPhases, enabledPhases])

  const displayedKey = displayedPhaseIds.join(',')

  // Rebuild the graph when the selection changes. Unselected phases are removed
  // rather than dimmed, and the remaining ones are re-laid-out consecutively.
  useEffect(() => {
    const next = buildPipelineData(displayedPhaseIds)
    setNodes(next.nodes)
    setEdges(next.edges)
    setSelectedNode(null)
  }, [displayedKey])

  const AVAILABLE_MODELS = [
    { id: 'us.amazon.nova-pro-v1:0', label: 'Nova Pro' },
    { id: 'us.amazon.nova-lite-v1:0', label: 'Nova Lite' },
    { id: 'us.amazon.nova-micro-v1:0', label: 'Nova Micro' },
    { id: 'us.amazon.nova-2-lite-v1:0', label: 'Nova 2 Lite' },
    { id: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', label: 'Claude Sonnet 4.5' },
    { id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', label: 'Claude Haiku 4.5' },
    { id: 'global.anthropic.claude-opus-4-7', label: 'Claude Opus 4.7' },
    { id: 'global.anthropic.claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'us.meta.llama4-maverick-17b-instruct-v1:0', label: 'Llama 4 Maverick 17B' },
    { id: 'us.meta.llama4-scout-17b-instruct-v1:0', label: 'Llama 4 Scout 17B' },
    { id: 'us.meta.llama3-3-70b-instruct-v1:0', label: 'Llama 3.3 70B' },
    { id: 'mistral.mistral-large-2407-v1:0', label: 'Mistral Large 2407' },
    { id: 'us.mistral.pixtral-large-2502-v1:0', label: 'Pixtral Large' },
    { id: 'us.deepseek.r1-v1:0', label: 'DeepSeek R1' },
    { id: 'deepseek.v3.2', label: 'DeepSeek V3.2' },
    { id: 'moonshotai.kimi-k2.5', label: 'Kimi K2.5' },
  ]

  // Load config options on mount
  useEffect(() => {
    import('../utils/api').then(({ api }) => {
      api.listDatasets().then(d => setDatasets(d || [])).catch(() => {})
      api.listAgents().then(a => setAgents(a || [])).catch(() => {})
      api.listPrompts().then(p => setPrompts(p?.data || p || [])).catch(() => {})
    })
  }, [])

  const updatePhaseConfig = (phase, field, value) => {
    setPhaseConfig(prev => ({ ...prev, [phase]: { ...prev[phase], [field]: value } }))
  }

  const isPhaseEnabled = (phase) => enabledPhases.includes(phase)

  const togglePhase = (phase) => {
    setEnabledPhases(prev => prev.includes(phase)
      ? prev.filter(p => p !== phase)
      : PHASE_ROWS.map(r => r.phase).filter(p => p === phase || prev.includes(p)))
  }

  const setAllPhases = (on) => setEnabledPhases(on ? PHASE_ROWS.map(r => r.phase) : [])

  const handleRun = () => {
    // Build config with arrays — strip empty arrays
    const config = { phase_config: {} }
    Object.entries(phaseConfig).forEach(([phase, cfg]) => {
      // Don't ship inputs for phases that aren't running — the payload should
      // describe the run that was actually requested.
      if (!isPhaseEnabled(phase)) return
      const cleaned = {}
      Object.entries(cfg).forEach(([k, v]) => {
        if (Array.isArray(v) && v.length > 0) cleaned[k] = v
      })
      if (Object.keys(cleaned).length > 0) config.phase_config[phase] = cleaned
    })
    // Only send `phases` when it's a real subset. Omitting it lets the runner
    // apply its own "all seven" default, so the two sides can't disagree.
    if (enabledPhases.length < PHASE_ROWS.length) {
      config.phases = PHASE_ROWS.map(r => r.phase).filter(p => enabledPhases.includes(p))
    }
    config.judge_model = judgeModel
    startPipeline(selectedModel, config)
  }

  // Sync global pipeline state to React Flow nodes
  useEffect(() => {
    setNodes(nds => nds.map(n => {
      const phaseNum = parseInt(n.id.split('-')[1])
      const phaseState = phases.find(p => p.id === phaseNum)
      if (!phaseState) return n
      const statusMap = { idle: 'idle', executing: 'running', complete: 'success', failed: 'failed', error: 'error', skipped: 'skipped' }
      return {
        ...n,
        data: Object.assign({}, n.data, {
          status: statusMap[phaseState.status] || 'idle',
          metric: phaseState.metric ? { label: 'Result', value: phaseState.metric } : n.data.metric,
        })
      }
    }))
    // Update edges. Looked up by the edge's own sourcePhase rather than by array
    // index: with a non-contiguous selection, edge 0 can run from phase 1 to
    // phase 6, so index-based lookup coloured the wrong edge.
    setEdges(eds => eds.map(e => {
      const sourcePhase = phases.find(p => p.id === e.sourcePhase)
      if (sourcePhase?.status === 'complete') {
        return { ...e, animated: false, style: { stroke: '#10b981', strokeWidth: 2.5 } }
      }
      if (sourcePhase?.status === 'failed') {
        return { ...e, animated: false, style: { stroke: '#f59e0b', strokeWidth: 2.5 } }
      }
      if (sourcePhase?.status === 'executing') {
        return { ...e, animated: true, style: { stroke: '#06b6d4', strokeWidth: 2.5 } }
      }
      if (sourcePhase?.status === 'error') {
        return { ...e, animated: false, style: { stroke: '#ef4444', strokeWidth: 2.5 } }
      }
      return { ...e, animated: false, style: { stroke: '#2a3555', strokeWidth: 2 } }
    }))
    // displayedKey is a dependency because rebuilding the graph resets every node
    // to 'idle'. Without it, changing the selection mid-run would wipe the
    // statuses already reported and never restore them.
  }, [phases, displayedKey])

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs])

  const onNodeClick = useCallback((_, node) => {
    setSelectedNode(node)
  }, [])

  // Keep selectedNode data in sync
  const activeSelectedNode = selectedNode
    ? { ...selectedNode, data: nodes.find(n => n.id === selectedNode.id)?.data || selectedNode.data }
    : null

  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}>
      {/* Main area: Graph + Detail Panel */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        {/* React Flow Graph */}
        <div style={{ flex: 1, height: '100%', position: 'relative' }}>
          <ReactFlow
            // Remounted when the phase set changes so fitView re-runs — it only
            // applies on mount, and one or two nodes on a canvas sized for seven
            // would otherwise sit tiny in a corner.
            key={displayedKey}
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeClick={onNodeClick}
            nodeTypes={nodeTypes}
            fitView
            fitViewOptions={{ padding: displayedPhaseIds.length <= 2 ? 0.6 : 0.3, maxZoom: 1.1 }}
            proOptions={{ hideAttribution: true }}
            minZoom={0.5}
            maxZoom={1.5}
          >
            <Background color="#1e293b" gap={24} size={1} />
            <Controls position="bottom-left" />
          </ReactFlow>

          {/* Controls overlay */}
          <div style={{ position: 'absolute', top: '12px', left: '12px', zIndex: 1000, display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', maxWidth: 'calc(100% - 220px)' }}>
            {!isRunning ? (
              <>
                <select value={selectedModel} onChange={e => setSelectedModel(e.target.value)}
                  title="Model under test" style={SELECT_STYLE}>
                  {AVAILABLE_MODELS.map(m => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </select>
                {/* The LLM judge, picked separately from the model under test. */}
                <select value={judgeModel} onChange={e => setJudgeModel(e.target.value)}
                  title="Model used as the LLM judge"
                  style={{
                    ...SELECT_STYLE,
                    // Replaces the `border` shorthand outright rather than layering
                    // borderColor over it, which would depend on property order.
                    border: judgeModel === selectedModel
                      ? '1px solid rgba(245,158,11,0.6)'
                      : '1px solid #2a3555',
                  }}>
                  {AVAILABLE_MODELS.map(m => (
                    <option key={m.id} value={m.id}>judge: {m.label}</option>
                  ))}
                </select>
                {judgeModel === selectedModel && (
                  // Allowed, but it is the confound this separation exists to
                  // avoid, so it is never silent.
                  <span title="A model grading its own output scores higher than an independent judge would, so these scores cannot be compared across models."
                    style={{
                      fontSize: '11px', color: '#f59e0b', fontFamily: 'monospace',
                      background: 'rgba(245,158,11,0.10)', border: '1px solid rgba(245,158,11,0.35)',
                      padding: '4px 8px', borderRadius: '4px',
                    }}>
                    ⚠ judging itself — not comparable across models
                  </span>
                )}
                <button onClick={() => setConfigOpen(!configOpen)} style={{
                  padding: '8px 12px', background: configOpen ? 'rgba(255,255,255,0.06)' : '#1a2035',
                  border: '1px solid #2a3555', borderRadius: '6px', color: '#cbd5e1',
                  fontSize: '11px', fontWeight: 600, cursor: 'pointer',
                }}>
                  ⚙ Configure Phases{enabledPhases.length < PHASE_ROWS.length
                    ? ` · ${enabledPhases.length}/${PHASE_ROWS.length}`
                    : ''} {configOpen ? '▾' : '▸'}
                </button>
                <button onClick={handleRun} disabled={enabledPhases.length === 0}
                  title={enabledPhases.length === 0 ? 'Select at least one phase to run' : undefined}
                  style={{
                    padding: '9px 16px',
                    background: enabledPhases.length === 0 ? '#334155' : '#cbd5e1',
                    border: 'none', borderRadius: '8px',
                    color: enabledPhases.length === 0 ? '#64748b' : '#0a0e1a',
                    fontSize: '12px', fontWeight: 700,
                    cursor: enabledPhases.length === 0 ? 'not-allowed' : 'pointer',
                  }}>▶ Run {enabledPhases.length === PHASE_ROWS.length
                    ? 'Pipeline'
                    : `${enabledPhases.length} Phase${enabledPhases.length === 1 ? '' : 's'}`}</button>
              </>
            ) : (
              <button onClick={stopPipeline} style={{
                padding: '10px 20px', background: 'linear-gradient(135deg, #ef4444, #dc2626)',
                border: 'none', borderRadius: '8px', color: 'white', fontSize: '12px', fontWeight: 600,
                cursor: 'pointer',
              }}>⏹ Stop</button>
            )}
            <span style={{ fontSize: '11px', color: statusText?.includes('✅') ? '#10b981' : statusText?.includes('❌') ? '#ef4444' : statusText?.includes('⚠') ? '#f59e0b' : '#94a3b8', fontFamily: 'monospace', background: 'rgba(0,0,0,0.6)', padding: '4px 8px', borderRadius: '4px' }}>
              {statusText || 'Ready'}
            </span>
            {/* Names the phases on screen, so a subset graph cannot be mistaken
                for the whole pipeline having shrunk. */}
            {!isRunning && enabledPhases.length === 0 && (
              // Zero selected is its own state. The graph falls back to drawing all
              // seven (an empty canvas reads as a broken one), so say plainly that
              // none of them would run.
              <span style={{
                fontSize: '11px', color: '#f59e0b', fontFamily: 'monospace',
                background: 'rgba(245,158,11,0.10)', border: '1px solid rgba(245,158,11,0.35)',
                padding: '4px 8px', borderRadius: '4px',
              }}>
                no phases selected — nothing will run
              </span>
            )}
            {displayedPhaseIds.length > 0 && displayedPhaseIds.length < PHASE_ROWS.length && (
              <span style={{
                fontSize: '11px', color: '#06b6d4', fontFamily: 'monospace',
                background: 'rgba(6,182,212,0.10)', border: '1px solid rgba(6,182,212,0.3)',
                padding: '4px 8px', borderRadius: '4px',
              }}>
                {displayedPhaseIds.length === 1 ? 'single phase' : `${displayedPhaseIds.length} of ${PHASE_ROWS.length} phases`}
                {': '}
                {displayedPhaseIds.map(n => `${n}·${PHASE_ROWS[n - 1].phase}`).join(' → ')}
                {isRunning ? '' : ' (not started)'}
              </span>
            )}
          </div>

          {/* Per-phase config modal — centered, roomy, scales to many datasets */}
          {configOpen && !isRunning && createPortalModal(
            <div onClick={() => setConfigOpen(false)} style={{
              position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 5000,
              display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
            }}>
              <div onClick={e => e.stopPropagation()} style={{
                background: '#0f1525', border: '1px solid #2a3555', borderRadius: '10px',
                padding: '20px 24px', width: 720, maxWidth: '100%', maxHeight: '85vh', overflowY: 'auto',
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <h3 style={{ margin: 0, fontSize: 16, color: 'var(--text-primary)' }}>Configure Pipeline</h3>
                  <button onClick={() => setConfigOpen(false)} style={{ padding: '4px 10px', fontSize: 12, background: 'transparent', color: '#94a3b8', border: '1px solid #2a3555', borderRadius: 5, cursor: 'pointer' }}>Done ×</button>
                </div>
                <p style={{ fontSize: 12, color: '#64748b', margin: '0 0 12px' }}>
                  Untick a phase to leave it out of this run — the phases are independent measurements,
                  so any subset is a valid run. Pick any number of datasets/prompts/agents per phase;
                  empty = built-in defaults. Each phase only offers compatible datasets.
                </p>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '0 0 12px' }}>
                  <span style={{ fontSize: 11, color: '#94a3b8' }}>
                    {enabledPhases.length} of {PHASE_ROWS.length} phases selected
                  </span>
                  <button onClick={() => setAllPhases(true)} style={{ padding: '3px 9px', fontSize: 10, background: 'transparent', color: '#94a3b8', border: '1px solid #2a3555', borderRadius: 4, cursor: 'pointer' }}>All</button>
                  <button onClick={() => setAllPhases(false)} style={{ padding: '3px 9px', fontSize: 10, background: 'transparent', color: '#94a3b8', border: '1px solid #2a3555', borderRadius: 4, cursor: 'pointer' }}>None</button>
                  {enabledPhases.length === 0 && (
                    <span style={{ fontSize: 11, color: '#f59e0b' }}>Select at least one phase to run.</span>
                  )}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {PHASE_ROWS.map(row => {
                    const cfg = phaseConfig[row.phase] || {}
                    const phaseDatasets = datasets.filter(d => d.phase === row.phase)
                    const phaseAgents = agents.filter(a => !row.agentTypes || row.agentTypes.includes(a.type))
                    const on = isPhaseEnabled(row.phase)
                    return (
                      <div key={row.phase} style={{
                        padding: '12px 14px',
                        background: on ? 'rgba(255,255,255,0.02)' : 'transparent',
                        border: `1px ${on ? 'solid' : 'dashed'} #1e293b`,
                        borderRadius: 8,
                      }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: on ? 10 : 0, cursor: 'pointer' }}>
                          <input type="checkbox" checked={on} onChange={() => togglePhase(row.phase)}
                            style={{ cursor: 'pointer', accentColor: '#06b6d4' }} />
                          <span style={{ fontSize: 12, fontWeight: 700, color: on ? '#cbd5e1' : '#64748b' }}>{row.label}</span>
                          {!on && <span style={{ fontSize: 10, color: '#64748b' }}>— skipped</span>}
                        </label>
                        {/* Inputs are hidden rather than disabled when a phase is
                            off: the selections are preserved in state and simply
                            not sent, so re-ticking restores them. */}
                        <div style={{ display: on ? 'flex' : 'none', gap: 14, flexWrap: 'wrap' }}>
                          {row.hasDataset && (
                            <div style={{ flex: '1 1 200px', minWidth: 180 }}>
                              <div style={MODAL_FIELD_LABEL}>Test Datasets ({phaseDatasets.length})</div>
                              <MultiSelect width="100%" placeholder="default"
                                options={phaseDatasets.map(d => ({ value: d.dataset_id, label: d.name, hint: `(${d.sample_count})` }))}
                                selected={cfg.dataset_ids || []}
                                onChange={v => updatePhaseConfig(row.phase, 'dataset_ids', v)} />
                            </div>
                          )}
                          {row.hasAgent && (
                            <div style={{ flex: '1 1 200px', minWidth: 180 }}>
                              <div style={MODAL_FIELD_LABEL}>Agents / Tool Servers ({phaseAgents.length})</div>
                              <MultiSelect width="100%" placeholder="default"
                                options={phaseAgents.map(a => ({
                                  value: a.agent_id,
                                  label: a.name,
                                  hint: a.type === 'mcp-tool-server' ? (a.cedar_enforced ? 'MCP · Cedar' : 'MCP') : undefined,
                                }))}
                                selected={cfg.agent_ids || []}
                                onChange={v => updatePhaseConfig(row.phase, 'agent_ids', v)} />
                            </div>
                          )}
                          {row.hasPrompt && (
                            <div style={{ flex: '1 1 200px', minWidth: 180 }}>
                              <div style={MODAL_FIELD_LABEL}>Prompt Variants ({prompts.length})</div>
                              <MultiSelect width="100%" placeholder="default"
                                options={prompts.map(p => ({ value: p.name, label: p.name }))}
                                selected={cfg.prompt_names || []}
                                onChange={v => updatePhaseConfig(row.phase, 'prompt_names', v)} />
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )}

          {/* CloudWatch link — always visible */}
          <div style={{ position: 'absolute', top: '12px', right: '12px', zIndex: 1000, display: 'flex', gap: '8px' }}>
            <a href={`https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#logsV2:log-groups$3FlogGroupNameFilter$3Daievaldemorunner`}
              target="_blank" rel="noopener noreferrer"
              style={{ fontSize: '10px', color: '#06b6d4', textDecoration: 'none', padding: '4px 10px', border: '1px solid #2a3555', borderRadius: '6px', background: 'rgba(0,0,0,0.6)' }}>
              📋 Runner Logs
            </a>
            <a href={`https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#logsV2:log-groups/log-group/$252Faws$252Flambda$252Fai-eval-fsi-api`}
              target="_blank" rel="noopener noreferrer"
              style={{ fontSize: '10px', color: '#06b6d4', textDecoration: 'none', padding: '4px 10px', border: '1px solid #2a3555', borderRadius: '6px', background: 'rgba(0,0,0,0.6)' }}>
              📋 API Logs
            </a>
          </div>
        </div>

        {/* Right Panel — Evaluation Tools + Execution Steps (subway style) */}
        {activeSelectedNode && (
          <DetailPanel
            node={activeSelectedNode}
            executionLog={logs.filter(l => l.text.includes(`Phase ${activeSelectedNode.data?.phase}`))}
            onClose={() => setSelectedNode(null)}
          />
        )}
      </div>

      {/* Bottom Log Drawer */}
      <div style={{ borderTop: '1px solid #2a3555', flexShrink: 0 }}>
        <div onClick={() => setLogOpen(!logOpen)} style={{
          padding: '6px 16px', background: '#0a0e14', cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        }}>
          <span style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            {logOpen ? '▼' : '▲'} Live Execution Log ({logs.length} events)
          </span>
          {sessionId && <span style={{ fontSize: '10px', color: '#4b5563', fontFamily: 'monospace' }}>Session: {sessionId.slice(0, 24)}</span>}
        </div>
        {logOpen && (
          <div style={{ height: '140px', overflow: 'auto', padding: '6px 16px', background: '#060910' }}>
            {logs.map((entry, i) => (
              <div key={i} style={{ marginBottom: '2px', fontSize: '11px', fontFamily: 'monospace', lineHeight: 1.5 }}>
                <span style={{ color: '#374151' }}>[{entry.time}]</span>{' '}
                <span style={{ color: entry.text.includes('✅') ? '#10b981' : entry.text.includes('❌') ? '#ef4444' : entry.text.includes('⚠') ? '#f59e0b' : '#94a3b8' }}>
                  {entry.text}
                </span>
              </div>
            ))}
            {logs.length === 0 && <p style={{ color: '#374151', fontSize: '11px' }}>Click "Run" to start...</p>}
            <div ref={logEndRef} />
          </div>
        )}
      </div>
    </div>
  )
}
