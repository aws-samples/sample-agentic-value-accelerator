// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { api } from '../utils/api'

export default function Registry() {
  const [records, setRecords] = useState([])
  const [loading, setLoading] = useState(true)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState(null)
  const [searching, setSearching] = useState(false)

  useEffect(() => {
    api.listRegistryRecords()
      .then(setRecords)
      .catch(() => setRecords([]))
      .finally(() => setLoading(false))
  }, [])

  const handleSearch = async () => {
    if (!searchQuery.trim()) { setSearchResults(null); return }
    setSearching(true)
    try {
      const results = await api.searchRegistry(searchQuery.trim())
      setSearchResults(results)
    } catch {
      setSearchResults([])
    } finally {
      setSearching(false)
    }
  }

  const displayRecords = searchResults !== null ? searchResults : records

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <h1 className="page-title" style={{ marginBottom: 4 }}>AWS Agent Registry</h1>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
          Centralized catalog of all agents, MCP servers, and tools. Semantic search powered by AWS Agent Registry.
        </p>
      </div>

      {/* Search bar */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 20 }}>
        <input
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleSearch()}
          placeholder='Search: "risk tools", "evaluation pipeline", "orchestrator"...'
          style={{ flex: 1, padding: '10px 14px', fontSize: 13, background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid #2a3555', borderRadius: 8, outline: 'none' }}
        />
        <button onClick={handleSearch} disabled={searching} style={BTN_PRIMARY}>
          {searching ? '...' : '🔍 Search'}
        </button>
        {searchResults !== null && (
          <button onClick={() => { setSearchResults(null); setSearchQuery('') }} style={BTN_GHOST}>Clear</button>
        )}
      </div>

      {searchResults !== null && (
        <div style={{ fontSize: 12, color: '#64748b', marginBottom: 12 }}>
          {searchResults.length} result{searchResults.length !== 1 ? 's' : ''} for "{searchQuery}"
        </div>
      )}

      {loading ? (
        <div className="empty-state"><h3>Loading registry...</h3></div>
      ) : displayRecords.length === 0 ? (
        <div className="empty-state"><h3>{searchResults !== null ? 'No results found' : 'No records in registry'}</h3></div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {displayRecords.map(r => <RegistryCard key={r.recordId || r.record_id} record={r} />)}
        </div>
      )}

      {/* Info footer */}
      <div style={{ marginTop: 24, padding: '14px 18px', background: 'rgba(255,255,255,0.015)', border: '1px solid #1e293b', borderRadius: 8 }}>
        <div style={{ fontSize: 11, color: '#64748b', lineHeight: 1.6 }}>
          <strong style={{ color: '#94a3b8' }}>About AWS Agent Registry:</strong> Fully managed discovery service with approval workflows, semantic search, and MCP-native access.
          Records go through DRAFT → PENDING_APPROVAL → APPROVED before becoming discoverable.
        </div>
      </div>
    </div>
  )
}

function RegistryCard({ record }) {
  const [expanded, setExpanded] = useState(false)
  const name = record.name || '—'
  const desc = record.description || ''
  const type = record.descriptorType || record.descriptor_type || 'CUSTOM'
  const status = record.status || 'APPROVED'
  const version = record.recordVersion || record.version || '1.0.0'

  // Parse inline content if available
  let metadata = null
  try {
    const descriptors = record.descriptors || {}
    const custom = descriptors.custom || {}
    const mcp = descriptors.mcp || {}
    // Try custom inlineContent first, then mcp server inlineContent
    const content = custom.inlineContent || mcp.server?.inlineContent || ''
    if (content) metadata = JSON.parse(content)
    // If MCP tools are present, merge them into metadata
    if (mcp.tools?.inlineContent) {
      const toolsDef = JSON.parse(mcp.tools.inlineContent)
      if (!metadata) metadata = {}
      metadata.tools = toolsDef.tools || toolsDef
    }
  } catch { /* ignore parse errors */ }

  const statusColor = {
    APPROVED: '#22c55e',
    DRAFT: '#eab308',
    PENDING_APPROVAL: '#f97316',
    REJECTED: '#ef4444',
    DEPRECATED: '#6b7280',
  }[status] || '#94a3b8'

  const typeIcon = {
    MCP: '⬡',
    CUSTOM: '◈',
    AGENT: '▸',
  }[type] || '•'

  return (
    <div className="card" style={{ padding: 0, borderLeft: `2px solid ${statusColor}33` }}>
      <div onClick={() => setExpanded(!expanded)} style={{ padding: '14px 18px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 14 }}>{typeIcon}</span>
            <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>{name}</span>
            <span style={{ padding: '2px 7px', borderRadius: 4, fontSize: 9, fontWeight: 700, color: statusColor, border: `1px solid ${statusColor}44`, textTransform: 'uppercase' }}>{status}</span>
            <span style={{ padding: '2px 7px', borderRadius: 4, fontSize: 9, color: '#64748b', border: '1px solid #2a3555' }}>{type}</span>
            <span style={{ fontSize: 10, color: '#475569' }}>v{version}</span>
          </div>
          <div style={{ fontSize: 12, color: '#64748b', marginTop: 4, maxWidth: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{desc}</div>
        </div>
        <span style={{ color: '#64748b', fontSize: 12 }}>{expanded ? '▾' : '▸'}</span>
      </div>

      {expanded && (
        <div style={{ borderTop: '1px solid #1e293b', padding: '14px 18px' }}>
          {metadata && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, fontSize: 12 }}>
              {metadata.type && <div><div style={FIELD_LABEL}>Type</div><code style={FIELD_VALUE}>{metadata.type}</code></div>}
              {metadata.protocol && <div><div style={FIELD_LABEL}>Protocol</div><code style={FIELD_VALUE}>{metadata.protocol}</code></div>}
              {metadata.runtime && <div><div style={FIELD_LABEL}>Runtime</div><code style={FIELD_VALUE}>{metadata.runtime}</code></div>}
              {metadata.model && <div><div style={FIELD_LABEL}>Model</div><code style={FIELD_VALUE}>{metadata.model}</code></div>}
              {metadata.authorization && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={FIELD_LABEL}>Authorization</div>
                  {typeof metadata.authorization === 'string' ? (
                    <code style={FIELD_VALUE}>{metadata.authorization}</code>
                  ) : (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {Object.entries(metadata.authorization).map(([k, v]) => (
                        <span key={k} style={TAG}>{k}: {v}</span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {metadata.tools && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={FIELD_LABEL}>Tools</div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {(Array.isArray(metadata.tools) ? metadata.tools : []).map((t, i) => (
                      <span key={i} style={TAG}>{typeof t === 'string' ? t : t.name}</span>
                    ))}
                  </div>
                </div>
              )}
              {metadata.specialists && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={FIELD_LABEL}>Specialists</div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {metadata.specialists.map((s, i) => <span key={i} style={TAG}>{s}</span>)}
                  </div>
                </div>
              )}
              {metadata.skills && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={FIELD_LABEL}>Skills</div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {metadata.skills.map((s, i) => <span key={i} style={TAG}>{typeof s === 'string' ? s : s.name || s.id}</span>)}
                  </div>
                </div>
              )}
              {metadata.phases && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={FIELD_LABEL}>Phases</div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {metadata.phases.map((p, i) => <span key={i} style={TAG}>{p}</span>)}
                  </div>
                </div>
              )}
              {metadata.cedar_policies && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={FIELD_LABEL}>Cedar Policies</div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {Object.entries(metadata.cedar_policies).map(([role, access]) => (
                      <span key={role} style={{ ...TAG, background: access === 'no access' ? 'rgba(239,68,68,0.08)' : 'rgba(34,197,94,0.08)' }}>
                        {role}: {access}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {!metadata && (
            <div style={{ fontSize: 12, color: '#64748b' }}>No additional metadata available.</div>
          )}
          <div style={{ marginTop: 12, fontSize: 10, color: '#475569' }}>
            Record ID: {record.recordId || record.record_id || '—'}
          </div>
        </div>
      )}
    </div>
  )
}

const BTN_PRIMARY = { padding: '10px 16px', fontSize: 12, fontWeight: 700, borderRadius: 8, background: '#334155', color: '#e2e8f0', border: '1px solid #475569', cursor: 'pointer' }
const BTN_GHOST = { padding: '10px 14px', fontSize: 12, fontWeight: 600, borderRadius: 8, background: 'transparent', color: '#94a3b8', border: '1px solid #2a3555', cursor: 'pointer' }
const FIELD_LABEL = { fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 2 }
const FIELD_VALUE = { color: '#cbd5e1', fontFamily: 'monospace', fontSize: 12 }
const TAG = { padding: '2px 8px', borderRadius: 4, fontSize: 10, fontFamily: 'monospace', background: 'rgba(255,255,255,0.03)', color: '#cbd5e1', border: '1px solid #2a3555' }
