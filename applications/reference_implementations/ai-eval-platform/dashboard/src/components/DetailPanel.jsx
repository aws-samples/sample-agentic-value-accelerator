// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
export default function DetailPanel({ node, executionLog, onClose }) {
  const { data } = node
  const phaseStatus = data.status || 'idle'

  // Map of tool name → docs URL. Lets us turn tool badges into docs links.
  const toolDocs = {
    'BLEU': 'https://aclanthology.org/P02-1040/',
    'ROUGE': 'https://aclanthology.org/W04-1013/',
    'LLM-Judge': 'https://arxiv.org/abs/2306.05685',
    'Promptfoo': 'https://www.promptfoo.dev/docs/intro',
    'Node.js': 'https://nodejs.org/',
    'RAGAS': 'https://docs.ragas.io/en/stable/',
    'DeepEval': 'https://docs.confident-ai.com/',
    'Strands': 'https://strandsagents.com/',
    'AgentEval': 'https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/evaluations.html',
    'Bedrock Guardrails': 'https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html',
    'Detoxify': 'https://github.com/unitaryai/detoxify',
  }

  // Status-aware colors
  const statusColors = {
    idle: { accent: '#64748b', bg: 'rgba(100,116,139,0.1)' },
    running: { accent: '#06b6d4', bg: 'rgba(6,182,212,0.08)' },
    success: { accent: '#10b981', bg: 'rgba(16,185,129,0.08)' },
    failed: { accent: '#f59e0b', bg: 'rgba(245,158,11,0.08)' },
    error: { accent: '#ef4444', bg: 'rgba(239,68,68,0.08)' },
  }
  const colors = statusColors[phaseStatus] || statusColors.idle

  // Determine step states based on phase status
  const getStepStatus = (stepIndex, totalSteps) => {
    if (phaseStatus === 'success') return 'done'
    if (phaseStatus === 'failed') return stepIndex < totalSteps - 1 ? 'done' : 'failed'
    if (phaseStatus === 'error') return stepIndex < totalSteps - 1 ? 'done' : 'error'
    if (phaseStatus === 'running') {
      // Animate through steps
      const progress = Math.floor((Date.now() / 3000) % totalSteps)
      if (stepIndex < progress) return 'done'
      if (stepIndex === progress) return 'active'
      return 'waiting'
    }
    return 'waiting'
  }

  return (
    <div style={{
      width: '380px',
      height: '100%',
      background: '#0d1321',
      borderLeft: `1px solid ${colors.accent}33`,
      overflow: 'auto',
      flexShrink: 0,
    }}>
      {/* Header */}
      <div style={{
        padding: '20px 24px',
        borderBottom: '1px solid #2a3555',
        position: 'sticky',
        top: 0,
        background: '#0d1321',
        zIndex: 1,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div>
            <span style={{ fontSize: '10px', fontWeight: 700, letterSpacing: '0.1em', textTransform: 'uppercase', color: colors.accent }}>
              Phase {data.phase}
            </span>
            <h2 style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px', color: '#f1f5f9' }}>
              {data.label}
            </h2>
            {/* Status badge */}
            {phaseStatus !== 'idle' && (
              <span style={{
                display: 'inline-block', marginTop: '6px', fontSize: '10px', fontWeight: 700,
                padding: '3px 10px', borderRadius: '12px',
                background: colors.bg, color: colors.accent,
                border: `1px solid ${colors.accent}40`,
                textTransform: 'uppercase', letterSpacing: '0.05em',
              }}>
                {phaseStatus === 'success' ? '✓ PASSED' : phaseStatus === 'failed' ? '✗ FAILED' : phaseStatus === 'running' ? '⟳ RUNNING' : phaseStatus === 'error' ? '✗ ERROR' : phaseStatus}
              </span>
            )}
          </div>
          <button onClick={onClose} style={{
            background: '#1a2035', border: '1px solid #2a3555', borderRadius: '6px',
            color: '#94a3b8', width: '28px', height: '28px', cursor: 'pointer', fontSize: '14px',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>×</button>
        </div>
      </div>

      {/* Tools — with status-aware coloring */}
      <div style={{ padding: '16px 24px', borderBottom: '1px solid #1e293b' }}>
        <h4 style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: '8px' }}>
          Evaluation Tools
        </h4>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {data.tools?.map((tool, i) => {
            // Tool badge color reflects phase status
            const toolColor = phaseStatus === 'success' ? '#10b981' :
                             phaseStatus === 'failed' ? '#f59e0b' :
                             phaseStatus === 'running' ? '#06b6d4' :
                             phaseStatus === 'error' ? '#ef4444' : '#8b5cf6'
            const docUrl = toolDocs[tool]
            const badgeProps = {
              style: {
                fontSize: '11px', fontWeight: 600, padding: '4px 10px', borderRadius: '5px',
                background: `${toolColor}15`, color: toolColor,
                border: `1px solid ${toolColor}40`,
                transition: 'all 0.15s ease',
                display: 'inline-flex', alignItems: 'center', gap: '4px',
              },
            }
            if (docUrl) {
              return (
                <a key={i} href={docUrl} target="_blank" rel="noopener noreferrer"
                  title={`Open ${tool} documentation`}
                  {...badgeProps}
                  style={{ ...badgeProps.style, textDecoration: 'none', cursor: 'pointer' }}>
                  {tool} <span style={{ fontSize: '9px', opacity: 0.7 }}>↗</span>
                </a>
              )
            }
            return (
              <span key={i} {...badgeProps}>{tool}</span>
            )
          })}
        </div>
      </div>

      {/* Execution Steps — Subway Style with live status */}
      <div style={{ padding: '16px 24px' }}>
        <h4 style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: '14px' }}>
          Execution Steps
        </h4>

        <div style={{ position: 'relative', paddingLeft: '28px' }}>
          {/* Vertical rail */}
          <div style={{
            position: 'absolute', left: '9px', top: '10px', bottom: '10px',
            width: '2px', background: '#2a3555', borderRadius: '1px',
          }} />

          {data.steps?.map((step, i) => {
            const stepStatus = getStepStatus(i, data.steps.length)
            const isComplete = stepStatus === 'done'
            const isActive = stepStatus === 'active'
            const isFailed = stepStatus === 'failed'
            const isError = stepStatus === 'error'

            const dotColor = isComplete ? '#10b981' : isActive ? '#06b6d4' : isFailed ? '#f59e0b' : isError ? '#ef4444' : '#374151'
            const textColor = isComplete ? '#e2e8f0' : isActive ? '#f1f5f9' : isFailed ? '#f59e0b' : isError ? '#ef4444' : '#64748b'

            return (
              <div key={i} style={{ position: 'relative', marginBottom: '4px', padding: '8px 0' }}>
                {/* Station dot */}
                <div style={{
                  position: 'absolute', left: '-24px', top: '12px',
                  width: '14px', height: '14px', borderRadius: '50%',
                  background: isActive ? '#0d1321' : dotColor,
                  border: `2.5px solid ${dotColor}`,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  boxShadow: isActive ? '0 0 8px rgba(6,182,212,0.6)' : isComplete ? '0 0 6px rgba(16,185,129,0.3)' : isFailed ? '0 0 6px rgba(245,158,11,0.3)' : 'none',
                  transition: 'all 0.4s ease',
                  zIndex: 2,
                }}>
                  {isComplete && <span style={{ fontSize: '8px', color: 'white', fontWeight: 700 }}>✓</span>}
                  {isFailed && <span style={{ fontSize: '8px', color: 'white', fontWeight: 700 }}>✗</span>}
                  {isError && <span style={{ fontSize: '8px', color: 'white', fontWeight: 700 }}>!</span>}
                  {isActive && <div style={{ width: '5px', height: '5px', borderRadius: '50%', background: '#06b6d4', animation: 'pulse-glow 1.2s infinite' }} />}
                </div>

                {/* Step content */}
                <div>
                  <p style={{ fontSize: '13px', fontWeight: isActive ? 700 : 600, color: textColor, transition: 'color 0.3s ease' }}>
                    {step.name}
                  </p>
                  <p style={{ fontSize: '11px', color: isComplete ? '#94a3b8' : '#4b5563', marginTop: '2px', transition: 'color 0.3s ease' }}>
                    {step.detail}
                  </p>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Result metric */}
      {data.metric && (
        <div style={{ padding: '16px 24px', borderTop: '1px solid #1e293b' }}>
          <h4 style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: '10px' }}>
            Result
          </h4>
          <div style={{
            padding: '12px 16px', background: colors.bg, borderRadius: '8px',
            border: `1px solid ${colors.accent}30`,
          }}>
            <span style={{ fontSize: '10px', color: '#64748b' }}>{data.metric.label}</span>
            <p style={{ fontSize: '18px', fontWeight: 700, color: colors.accent, fontFamily: 'monospace', marginTop: '4px' }}>
              {data.metric.value}
            </p>
          </div>
        </div>
      )}

      {/* Metrics grid */}
      {data.metrics && phaseStatus === 'idle' && (
        <div style={{ padding: '16px 24px', borderTop: '1px solid #1e293b' }}>
          <h4 style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: '10px' }}>
            Metrics
          </h4>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
            {data.metrics.map((m, i) => (
              <div key={i} style={{ padding: '10px', background: 'rgba(0,0,0,0.3)', borderRadius: '8px', border: '1px solid #1e293b' }}>
                <p style={{ fontSize: '10px', color: '#64748b' }}>{m.name}</p>
                <p style={{ fontSize: '15px', fontWeight: 700, color: '#f1f5f9', fontFamily: 'monospace', marginTop: '2px' }}>{m.value}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
