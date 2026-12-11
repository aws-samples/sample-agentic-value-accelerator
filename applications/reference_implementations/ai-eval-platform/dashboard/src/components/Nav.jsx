// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { NavLink } from 'react-router-dom'

export default function Nav({ collapsed, onToggle }) {
  const link = (to, label, icon, end = false) => (
    <NavLink to={to} end={end} className={({ isActive }) => isActive ? 'active' : ''} title={label}>
      <span style={{ fontSize: '14px', width: '20px', textAlign: 'center', flexShrink: 0 }}>{icon}</span>
      {!collapsed && <span>{label}</span>}
    </NavLink>
  )

  return (
    <nav className="sidebar" style={{ width: collapsed ? '56px' : '240px', transition: 'width 0.25s ease' }}>
      <div style={{
        padding: '12px',
        display: 'flex',
        justifyContent: collapsed ? 'center' : 'flex-end',
        borderBottom: '1px solid #2a3555',
      }}>
        <button
          onClick={onToggle}
          style={{
            background: 'transparent',
            border: '1px solid #2a3555',
            borderRadius: '6px',
            color: '#64748b',
            width: '28px',
            height: '28px',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '12px',
          }}
          title={collapsed ? 'Expand' : 'Collapse'}
        >
          {collapsed ? '▸' : '◂'}
        </button>
      </div>

      <div className="sidebar-header" style={{ padding: collapsed ? '12px 0' : '16px 20px', textAlign: collapsed ? 'center' : 'left' }}>
        {collapsed ? (
          <span style={{ fontSize: '18px' }}>⚡</span>
        ) : (
          <>
            <h2>⚡ AI Agent Evaluation</h2>
            <p className="subtitle">Trade Operations</p>
          </>
        )}
      </div>

      {link('/', 'Overview', '⌂', true)}
      {link('/pipeline', 'Live Pipeline', '◈')}
      {link('/runs', 'Eval Runs', '▤')}

      {!collapsed && <div className="section-label">Analysis</div>}
      {link('/models', 'Model Quality', '①')}
      {link('/prompt-compare', 'Prompt Compare', '②')}
      {link('/rag', 'RAG Health', '③')}
      {link('/trajectory', 'Agent Trajectory', '④')}
      {link('/multi-agent', 'Multi-Agent', '⑤')}
      {link('/safety', 'Safety', '⑥')}
      {link('/trends', 'Trends', '📈')}
      {link('/regressions', 'Regressions', '⚠')}

      {!collapsed && <div className="section-label">Config</div>}
      {link('/prompts', 'Prompts', '✎')}
      {link('/datasets', 'Test Datasets', '◫')}
      {link('/agents', 'Eval Agents', '▸')}

      {!collapsed && <div className="section-label">Discovery</div>}
      {link('/registry', 'Agent Registry', '⬡')}
    </nav>
  )
}
