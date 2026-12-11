// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
export default function ScoreBar({ value, max = 1.0, label }) {
  const pct = Math.min((value / max) * 100, 100)
  const cls = pct >= 80 ? 'good' : pct >= 50 ? 'warn' : 'bad'
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      {label && <span style={{ fontSize: 12, color: '#687078', minWidth: 80 }}>{label}</span>}
      <div className="metric-bar" style={{ flex: 1 }}>
        <div className={`fill ${cls}`} style={{ width: `${pct}%` }} />
      </div>
      <span style={{ fontSize: 12, fontWeight: 600, minWidth: 45, textAlign: 'right' }}>
        {typeof value === 'number' ? value.toFixed(4) : value}
      </span>
    </div>
  )
}
