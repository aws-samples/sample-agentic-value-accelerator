// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'

/**
 * Compact multi-select dropdown.
 * Shows "N selected" in a button; click opens a checkbox list.
 * The dropdown list is rendered in a portal (document.body) with fixed
 * positioning so it's never clipped by scrollable/overflow parents.
 */
export default function MultiSelect({ options, selected, onChange, placeholder = 'Select', width = 160 }) {
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState(null)
  const [search, setSearch] = useState('')
  const btnRef = useRef(null)
  const popRef = useRef(null)

  // Recompute position when opening
  const openDropdown = () => {
    if (btnRef.current) {
      const r = btnRef.current.getBoundingClientRect()
      setRect({ left: r.left, top: r.bottom + 2, width: r.width })
    }
    setSearch('')
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const handler = (e) => {
      if (btnRef.current?.contains(e.target)) return
      if (popRef.current?.contains(e.target)) return
      setOpen(false)
    }
    const onScroll = () => {
      if (btnRef.current) {
        const r = btnRef.current.getBoundingClientRect()
        setRect({ left: r.left, top: r.bottom + 2, width: r.width })
      }
    }
    document.addEventListener('mousedown', handler)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      document.removeEventListener('mousedown', handler)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [open])

  const toggle = (value) => {
    if (selected.includes(value)) onChange(selected.filter(v => v !== value))
    else onChange([...selected, value])
  }

  const label = selected.length === 0
    ? placeholder
    : selected.length === 1
      ? (options.find(o => o.value === selected[0])?.label || selected[0])
      : `${selected.length} selected`

  const filtered = search
    ? options.filter(o => o.label.toLowerCase().includes(search.toLowerCase()))
    : options
  const showSearch = options.length > 6

  return (
    <div style={{ position: 'relative', width }}>
      <button ref={btnRef} onClick={() => open ? setOpen(false) : openDropdown()} style={{
        width: '100%', padding: '6px 9px', background: '#1a2035', border: '1px solid #2a3555',
        borderRadius: '5px', color: selected.length ? '#cbd5e1' : '#64748b', fontSize: '11px',
        cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        textAlign: 'left',
      }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        <span style={{ fontSize: 8, color: '#64748b', flexShrink: 0, marginLeft: 4 }}>▾</span>
      </button>

      {open && rect && createPortal(
        <div ref={popRef} style={{
          position: 'fixed', left: rect.left, top: rect.top, minWidth: rect.width, maxWidth: 340,
          maxHeight: 280, overflow: 'hidden', zIndex: 9999, display: 'flex', flexDirection: 'column',
          background: '#0f1525', border: '1px solid #2a3555', borderRadius: '6px',
          boxShadow: '0 8px 24px rgba(0,0,0,0.6)', padding: 4,
        }}>
          {showSearch && (
            <input autoFocus value={search} onChange={e => setSearch(e.target.value)} placeholder="Search..."
              style={{ margin: 4, padding: '5px 8px', background: '#1a2035', border: '1px solid #2a3555', borderRadius: 4, color: '#cbd5e1', fontSize: 11, outline: 'none' }} />
          )}
          <div style={{ overflowY: 'auto', flex: 1 }}>
            {filtered.length === 0 ? (
              <div style={{ fontSize: 10, color: '#475569', padding: '6px 8px' }}>{options.length === 0 ? 'None available' : 'No matches'}</div>
            ) : filtered.map(o => (
              <label key={o.value} style={{
                display: 'flex', alignItems: 'center', gap: 7, padding: '5px 8px', borderRadius: 4,
                fontSize: 11, color: '#cbd5e1', cursor: 'pointer', whiteSpace: 'nowrap',
              }}
                onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.04)'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
                <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} style={{ accentColor: '#94a3b8' }} />
                <span>{o.label}</span>
                {o.hint && <span style={{ color: '#475569', fontSize: 10 }}>{o.hint}</span>}
              </label>
            ))}
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
