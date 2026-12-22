import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { HistoryEntry } from '../../../shared/types'
import { useApp } from '../state'
import { IconSearch, IconTerminal, IconTrash } from '../icons'

function timeAgo(at: number): string {
  const s = Math.max(1, Math.round((Date.now() - at) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

/**
 * Ctrl+Shift+R: search every command typed in any Termite terminal, across
 * hosts, and insert the chosen one at the active prompt. Insert only — the
 * command sits at the prompt for the user to edit or submit. Ctrl+R itself is
 * left alone: the remote shell's own reverse-search still works.
 */
export default function HistoryPalette({
  currentHostId,
  onInsert,
  onClose
}: {
  /** host of the active terminal tab, for the "this host" filter */
  currentHostId: string | null
  onInsert: (command: string) => void
  onClose: () => void
}): JSX.Element {
  const { toast } = useApp()
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const [query, setQuery] = useState('')
  const [hostOnly, setHostOnly] = useState(false)
  const [selected, setSelected] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    window.termite.history.list().then(setEntries).catch(() => setEntries([]))
  }, [])

  const matches = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    return entries
      .filter((e) => !hostOnly || e.hostId === currentHostId)
      .filter((e) => {
        const hay = `${e.command} ${e.hostLabel}`.toLowerCase()
        return terms.every((t) => hay.includes(t))
      })
      .slice(0, 50)
  }, [entries, query, hostOnly, currentHostId])

  useEffect(() => setSelected(0), [query, hostOnly])
  useEffect(() => {
    listRef.current
      ?.querySelector('.history-row.selected')
      ?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const choose = (entry: HistoryEntry): void => {
    onInsert(entry.command)
    onClose()
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelected((s) => Math.min(s + 1, matches.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelected((s) => Math.max(s - 1, 0))
    } else if (e.key === 'Enter' && matches[selected]) {
      e.preventDefault()
      choose(matches[selected])
    } else if (e.key === 'Tab') {
      e.preventDefault()
      setHostOnly((v) => !v)
    }
  }

  return (
    <div className="modal-backdrop history-backdrop" onMouseDown={onClose}>
      <div className="history-palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="history-input-row">
          <IconSearch size={15} />
          <input
            type="text"
            autoFocus
            placeholder="Search command history across hosts…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {currentHostId && (
            <label className={`host-chip ${hostOnly ? 'on' : ''}`} title="Tab toggles">
              <input type="checkbox" checked={hostOnly} onChange={(e) => setHostOnly(e.target.checked)} />
              this host
            </label>
          )}
          <button
            className="icon-btn danger"
            title="Clear all history"
            onClick={async () => {
              if (!confirm('Clear the entire command history?')) return
              await window.termite.history.clear()
              setEntries([])
              toast('Command history cleared')
            }}
          >
            <IconTrash size={14} />
          </button>
        </div>
        <div className="history-list" ref={listRef}>
          {matches.map((e, i) => (
            <button
              key={e.id}
              className={`history-row ${i === selected ? 'selected' : ''}`}
              onMouseEnter={() => setSelected(i)}
              onClick={() => choose(e)}
            >
              <code className="history-cmd">{e.command}</code>
              <span className="history-meta">
                <IconTerminal size={11} /> {e.hostLabel} · {timeAgo(e.at)}
              </span>
            </button>
          ))}
          {matches.length === 0 && (
            <div className="history-empty">
              {entries.length === 0
                ? 'Nothing yet — commands you type in terminals land here.'
                : 'No matches.'}
            </div>
          )}
        </div>
        <div className="history-footer hint">
          Enter inserts at the prompt without running · Tab filters to this host · Esc closes
        </div>
      </div>
    </div>
  )
}
