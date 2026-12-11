// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { memo } from 'react'
import { Handle, Position } from '@xyflow/react'

const statusConfig = {
  idle: { color: 'var(--text-muted)', bg: 'rgba(100, 116, 139, 0.1)', border: 'var(--border)', icon: '○', glow: 'none' },
  running: { color: 'var(--accent-cyan)', bg: 'rgba(6, 182, 212, 0.08)', border: 'var(--accent-cyan)', icon: '⟳', glow: '0 0 20px rgba(6, 182, 212, 0.3)' },
  success: { color: 'var(--accent-green)', bg: 'rgba(16, 185, 129, 0.08)', border: 'var(--accent-green)', icon: '✓', glow: '0 0 20px rgba(16, 185, 129, 0.2)' },
  failed: { color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.08)', border: '#f59e0b', icon: '⚠', glow: '0 0 20px rgba(245, 158, 11, 0.2)' },
  error: { color: 'var(--accent-red)', bg: 'rgba(239, 68, 68, 0.08)', border: 'var(--accent-red)', icon: '✗', glow: '0 0 20px rgba(239, 68, 68, 0.3)' },
  // Deselected for this run. Deliberately colourless and dashed so it cannot be
  // mistaken for a phase that ran — 'skipped' is the absence of a measurement,
  // not a result.
  skipped: { color: 'var(--text-muted)', bg: 'rgba(100, 116, 139, 0.04)', border: 'var(--border)', icon: '⏭', glow: 'none' },
}

function PhaseNode({ data, selected }) {
  const status = statusConfig[data.status || 'idle']
  const isRunning = data.status === 'running'
  const isSkipped = data.status === 'skipped'

  return (
    <div style={{
      width: '220px',
      background: status.bg,
      backdropFilter: 'blur(12px)',
      opacity: isSkipped ? 0.45 : 1,
      border: `1.5px ${isSkipped ? 'dashed' : 'solid'} ${selected ? 'var(--accent-blue)' : status.border}`,
      borderRadius: 'var(--radius-lg)',
      padding: '20px',
      cursor: 'pointer',
      transition: 'all 0.4s cubic-bezier(0.4, 0, 0.2, 1)',
      boxShadow: selected
        ? '0 0 0 3px rgba(59, 130, 246, 0.2), 0 8px 32px rgba(0,0,0,0.4)'
        : status.glow !== 'none'
          ? `${status.glow}, 0 4px 16px rgba(0,0,0,0.3)`
          : '0 4px 16px rgba(0,0,0,0.3)',
      transform: selected ? 'scale(1.02)' : 'scale(1)',
    }}>
      <Handle type="target" position={Position.Left} style={{ background: status.color, width: '10px', height: '10px', border: '2px solid var(--bg-primary)' }} />
      <Handle type="source" position={Position.Right} style={{ background: status.color, width: '10px', height: '10px', border: '2px solid var(--bg-primary)' }} />

      {/* Phase number badge */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: '12px',
      }}>
        <span style={{
          fontSize: '10px',
          fontWeight: 700,
          letterSpacing: '0.1em',
          textTransform: 'uppercase',
          color: status.color,
          background: `${status.color}15`,
          padding: '3px 8px',
          borderRadius: '6px',
        }}>
          Phase {data.phase}
        </span>
        <span style={{
          fontSize: '16px',
          animation: isRunning ? 'spin 1s linear infinite' : 'none',
          display: 'inline-block',
        }}>
          {status.icon}
        </span>
      </div>

      {/* Title */}
      <h3 style={{
        fontSize: '14px',
        fontWeight: 700,
        color: 'var(--text-primary)',
        marginBottom: '6px',
        lineHeight: 1.3,
      }}>
        {data.label}
      </h3>

      {/* Subtitle */}
      <p style={{
        fontSize: '11px',
        color: 'var(--text-secondary)',
        lineHeight: 1.4,
        marginBottom: '12px',
      }}>
        {data.subtitle}
      </p>

      {/* Tools badges */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '10px' }}>
        {data.tools?.map((tool, i) => (
          <span key={i} style={{
            fontSize: '9px',
            fontWeight: 700,
            padding: '3px 7px',
            borderRadius: '4px',
            background: 'rgba(139, 92, 246, 0.2)',
            color: '#c4b5fd',
            border: '1px solid rgba(139, 92, 246, 0.4)',
            letterSpacing: '0.02em',
          }}>
            {tool}
          </span>
        ))}
      </div>

      {/* Metric display */}
      {data.metric && (
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 10px',
          background: 'rgba(0,0,0,0.2)',
          borderRadius: '8px',
          marginTop: '4px',
        }}>
          <span style={{ fontSize: '10px', color: 'var(--text-muted)' }}>{data.metric.label}</span>
          <span style={{
            fontSize: '14px',
            fontWeight: 700,
            color: status.color,
            fontFamily: 'monospace',
          }}>
            {data.metric.value}
          </span>
        </div>
      )}

      {/* Progress bar for running state */}
      {isRunning && (
        <div style={{
          marginTop: '10px',
          height: '3px',
          borderRadius: '2px',
          background: 'rgba(6, 182, 212, 0.2)',
          overflow: 'hidden',
        }}>
          <div style={{
            height: '100%',
            width: `${data.progress || 50}%`,
            background: 'linear-gradient(90deg, var(--accent-cyan), var(--accent-blue))',
            borderRadius: '2px',
            transition: 'width 0.5s ease',
          }} />
        </div>
      )}

      {/* Latency */}
      {data.latency && (
        <div style={{
          marginTop: '8px',
          fontSize: '10px',
          color: 'var(--text-muted)',
          textAlign: 'right',
          fontFamily: 'monospace',
        }}>
          ⏱ {data.latency}
        </div>
      )}
    </div>
  )
}

export default memo(PhaseNode)
