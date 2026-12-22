import { useCallback, useEffect, useState, type JSX } from 'react'
import type { AuditEvent, RecordingEntry, SessionLogSummary } from '../../../shared/types'
import { IconCopy, IconFolder, IconPlay, IconRefresh, IconSearch, IconTrash, IconX } from '../icons'
import { useApp } from '../state'
import { getTerminalTheme } from '../themes'
import { isRenderBusy, renderRecordingToVideo } from '../recording/renderCast'

/**
 * Collapse a raw PTY stream into readable text. Transcripts are recorded as
 * the bytes that crossed the wire, so they are full of colour codes, prompt
 * redraws and title updates — this strips ANSI/OSC sequences, applies
 * carriage-return overwrites (progress bars) and backspaces, and drops the
 * rest of the control noise, leaving roughly what was on screen.
 */
function cleanTranscript(raw: string): string {
  const stripped = raw
    // OSC — window titles, hyperlinks: ESC ] … (BEL | ESC \)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    // CSI — colours, cursor movement: ESC [ params final
    .replace(/\x1b\[[0-9;?:<=>]*[ -/]*[@-~]/g, '')
    // charset selection and other two-character escapes
    .replace(/\x1b[()#%][0-9A-Za-z]/g, '')
    .replace(/\x1b[@-_=><]/g, '')
  const lines = stripped.split('\n').map((rawLine) => {
    let line = rawLine
    // backspace erases the character before it
    while (/[^\x08]\x08/.test(line)) line = line.replace(/[^\x08]\x08/g, '')
    // carriage return rewrites the line from column 0 (spinners, progress bars):
    // later text overwrites earlier text, longer remainders survive
    let acc = ''
    for (const part of line.split('\r')) {
      acc = part + (part.length < acc.length ? acc.slice(part.length) : '')
    }
    return acc.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trimEnd()
  })
  return lines.join('\n').replace(/\n{4,}/g, '\n\n\n').trim()
}

function fmtDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  const m = Math.floor(s / 60)
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`
  return m ? `${m}m ${s % 60}s` : `${s}s`
}

export default function AuditPanel(): JSX.Element {
  const [events, setEvents] = useState<AuditEvent[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<AuditEvent | null>(null)
  // The event log records that a session happened; the transcript records what
  // was typed in it. Both are already captured — only the events were shown.
  const [tab, setTab] = useState<'events' | 'sessions' | 'recordings'>('events')
  const [sessions, setSessions] = useState<SessionLogSummary[]>([])
  const [openSession, setOpenSession] = useState<SessionLogSummary | null>(null)
  const [transcript, setTranscript] = useState<string>('')
  const [transcriptLoading, setTranscriptLoading] = useState(false)
  const [recordings, setRecordings] = useState<RecordingEntry[]>([])
  const [renderProgress, setRenderProgress] = useState<{ id: string; value: number } | null>(null)
  const [speeds, setSpeeds] = useState<Record<string, number>>({})
  const { toast, setAiSubject, settings } = useApp()

  // Escape closes the detail view, matching every other panel in the app.
  useEffect(() => {
    if (!selected && !openSession) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setSelected(null)
      setOpenSession(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected, openSession])

  const load = useCallback(async (search = query): Promise<void> => {
    setLoading(true)
    try { setEvents(await window.termite.activity.audit(search)) } finally { setLoading(false) }
  }, [query])

  const loadSessions = useCallback(async (search = query): Promise<void> => {
    setLoading(true)
    try { setSessions(await window.termite.activity.sessions(search)) } finally { setLoading(false) }
  }, [query])

  const loadRecordings = useCallback(async (): Promise<void> => {
    setLoading(true)
    try { setRecordings(await window.termite.recordings.list()) } finally { setLoading(false) }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => {
      if (tab === 'events') void load(query)
      else if (tab === 'sessions') void loadSessions(query)
      else void loadRecordings()
    }, 180)
    return () => clearTimeout(timer)
  }, [query, tab, load, loadSessions, loadRecordings])

  /** Render (or re-render) a recording's video at the row's chosen speed. */
  const renderVideo = async (entry: RecordingEntry): Promise<void> => {
    if (isRenderBusy()) {
      toast('Another video is already rendering — one at a time.', 'warn')
      return
    }
    setRenderProgress({ id: entry.id, value: 0 })
    try {
      await renderRecordingToVideo(entry.id, {
        speed: speeds[entry.id] ?? 1,
        fontFamily: settings.fontFamily,
        fontSize: settings.fontSize,
        theme: getTerminalTheme(settings.terminalTheme).theme,
        onProgress: (f) => setRenderProgress({ id: entry.id, value: f })
      })
      toast('Video rendered')
      await loadRecordings()
    } catch (err) {
      toast(`Render failed: ${err instanceof Error ? err.message : err}`, 'error')
    } finally {
      setRenderProgress(null)
    }
  }

  const deleteRecording = async (entry: RecordingEntry): Promise<void> => {
    if (!confirm(`Delete this recording of ${entry.hostLabel}?\n\nThe capture and its video are removed from disk. This cannot be undone.`)) return
    await window.termite.recordings.delete(entry.id)
    toast('Recording deleted')
    await loadRecordings()
  }

  const showSession = async (item: SessionLogSummary): Promise<void> => {
    setSelected(null)
    setOpenSession(item)
    setTranscriptLoading(true)
    try { setTranscript(cleanTranscript(await window.termite.activity.session(item.id))) } finally { setTranscriptLoading(false) }
  }

  // Offer the open transcript, or the open event, to the AI drawer. Withdrawn
  // when nothing is open or the page is left, so the drawer never claims context
  // it no longer has.
  useEffect(() => {
    if (openSession) {
      setAiSubject({
        label: `session · ${openSession.hostLabel}`,
        kind: 'summarize',
        context: () => transcript,
        actions: [
          { label: 'What happened here', prompt: 'Summarise this session: what was run, what the results were, and anything notable.' },
          { label: 'Explain any errors', prompt: 'Are there errors in this session? Explain them and how to fix them.' },
          { label: 'What commands ran', prompt: 'List the commands that were run in this session, in order, with a one-line note on what each did.' }
        ]
      })
    } else if (selected) {
      setAiSubject({
        label: `event · ${selected.action}`,
        kind: 'explain-output',
        context: () => JSON.stringify(selected, null, 2),
        actions: [{ label: 'Explain this event', prompt: 'Explain this audit event in plain language, and whether it is worth attention.' }]
      })
    } else {
      // Closing the detail here is deliberate, so the subject goes with it.
      setAiSubject(null)
    }
    // No unmount cleanup: leaving this page for a terminal should keep whatever
    // was open as the thing the AI is talking about.
  }, [openSession, selected, transcript, setAiSubject])

  return (
    <div className="audit-page">
      <div className="audit-heading">
        <div>
          <h1>Audit log</h1>
          <p>
            {tab === 'recordings'
              ? 'Videos of recorded terminal sessions. Stored only on this machine, never uploaded — anything that was on screen while recording, secrets included, is in the video.'
              : 'Who did what, where, and when. Events are retained locally for 30 days.'}
          </p>
        </div>
        <button className="btn" onClick={() => void (tab === 'events' ? load() : tab === 'sessions' ? loadSessions() : loadRecordings())}>
          <IconRefresh size={14} /> Refresh
        </button>
      </div>
      <div className="audit-tabs">
        <button className={`audit-tab ${tab === 'events' ? 'on' : ''}`} onClick={() => { setTab('events'); setOpenSession(null) }}>
          Events
        </button>
        <button className={`audit-tab ${tab === 'sessions' ? 'on' : ''}`} onClick={() => { setTab('sessions'); setSelected(null) }}>
          Session transcripts
        </button>
        <button className={`audit-tab ${tab === 'recordings' ? 'on' : ''}`} onClick={() => { setTab('recordings'); setSelected(null); setOpenSession(null) }}>
          Recordings
        </button>
      </div>
      <label className="audit-search">
        <IconSearch size={15} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={
            tab === 'events'
              ? 'Search actor, action, host, command…'
              : tab === 'sessions'
                ? 'Search host or transcript contents…'
                : 'Search host…'
          }
        />
      </label>
      <div className="audit-body">
      {tab === 'recordings' ? (
        <div className="audit-table-wrap">
          <table className="audit-table">
            <thead><tr><th>Host</th><th>Started</th><th>Duration</th><th>Captured</th><th>Video</th><th>Actions</th></tr></thead>
            <tbody>
              {recordings
                .filter((r) => !query.trim() || r.hostLabel.toLowerCase().includes(query.trim().toLowerCase()))
                .map((r) => {
                  const live = !r.endedAt
                  const rendering = renderProgress?.id === r.id
                  return (
                    <tr key={r.id} className="audit-row">
                      <td>{r.hostLabel}</td>
                      <td className="audit-when">{new Date(r.startedAt).toLocaleString()}</td>
                      <td className="audit-when">{live ? 'recording…' : fmtDuration((r.endedAt ?? r.startedAt) - r.startedAt)}</td>
                      <td>{r.bytes.toLocaleString()} bytes</td>
                      <td>{r.videoFile ? r.videoFile.split('.').pop()?.toUpperCase() : '—'}</td>
                      <td>
                        <div className="rec-actions">
                        {rendering ? (
                          <span className="hint">Rendering… {Math.round((renderProgress?.value ?? 0) * 100)}%</span>
                        ) : live ? (
                          <span className="hint">Stop it from the terminal tab</span>
                        ) : (
                          <>
                            <button
                              className="icon-btn"
                              title={r.videoFile ? 'Play the video' : 'No video yet — render it first'}
                              disabled={!r.videoFile}
                              onClick={() => void window.termite.recordings.play(r.id).catch((err: Error) => toast(err.message, 'error'))}
                            >
                              <IconPlay size={14} />
                            </button>
                            <select
                              className="rec-speed"
                              title="Playback speed for the rendered video"
                              value={speeds[r.id] ?? 1}
                              onChange={(e) => setSpeeds((prev) => ({ ...prev, [r.id]: Number(e.target.value) }))}
                            >
                              <option value={1}>1×</option>
                              <option value={2}>2×</option>
                              <option value={4}>4×</option>
                            </select>
                            <button className="btn" onClick={() => void renderVideo(r)}>
                              {r.videoFile ? 'Re-render' : 'Render'}
                            </button>
                            <button className="icon-btn" title="Reveal in folder" onClick={() => void window.termite.recordings.reveal(r.id)}>
                              <IconFolder size={14} />
                            </button>
                            <button className="icon-btn" title="Delete recording" onClick={() => void deleteRecording(r)}>
                              <IconTrash size={14} />
                            </button>
                          </>
                        )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              {!loading && recordings.length === 0 && (
                <tr><td colSpan={6} className="audit-empty">No recordings yet. Press Record in a terminal tab to make one.</td></tr>
              )}
            </tbody>
          </table>
          {loading && <div className="audit-loading">Loading recordings…</div>}
        </div>
      ) : tab === 'sessions' ? (
        <div className="audit-table-wrap">
          <table className="audit-table">
            <thead><tr><th>Host</th><th>Started</th><th>Ended</th><th>Recorded</th></tr></thead>
            <tbody>
              {sessions.map((item) => (
                <tr
                  key={item.id}
                  className={`audit-row ${openSession?.id === item.id ? 'selected' : ''}`}
                  tabIndex={0}
                  role="button"
                  onClick={() => void showSession(item)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void showSession(item) }
                  }}
                >
                  <td>{item.hostLabel}</td>
                  <td className="audit-when">{new Date(item.startedAt).toLocaleString()}</td>
                  <td className="audit-when">{item.endedAt ? new Date(item.endedAt).toLocaleTimeString() : 'still open'}</td>
                  <td>{item.bytes.toLocaleString()} bytes</td>
                </tr>
              ))}
              {!loading && sessions.length === 0 && (
                <tr><td colSpan={4} className="audit-empty">No session transcripts in the last 30 days.</td></tr>
              )}
            </tbody>
          </table>
          {loading && <div className="audit-loading">Loading sessions…</div>}
        </div>
      ) : (
      <div className="audit-table-wrap">
        <table className="audit-table">
          <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Result</th><th>What</th></tr></thead>
          <tbody>
            {events.map((event) => (
              <tr
                key={event.id}
                className={`audit-row ${selected?.id === event.id ? 'selected' : ''}`}
                tabIndex={0}
                role="button"
                onClick={() => setSelected(event)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelected(event)
                  }
                }}
              >
                <td className="audit-when" title={new Date(event.at).toISOString()}>{new Date(event.at).toLocaleString()}</td>
                <td>{event.actor ?? 'local user'}</td>
                <td><code>{event.action}</code></td>
                <td>{event.target ?? '—'}</td>
                <td><span className={`audit-outcome ${event.outcome}`}>{event.outcome}</span></td>
                <td className="audit-detail" title={event.detail}>{event.detail ?? '—'}</td>
              </tr>
            ))}
            {!loading && events.length === 0 && <tr><td colSpan={6} className="audit-empty">No matching events in the last 30 days.</td></tr>}
          </tbody>
        </table>
        {loading && <div className="audit-loading">Loading audit events…</div>}
      </div>
      )}

      {openSession && (
        <div className="audit-detail-pane">
          <div className="audit-detail-head">
            <span className="audit-detail-title">{openSession.hostLabel}</span>
            <span className="hint">{new Date(openSession.startedAt).toLocaleString()}</span>
            <span className="titlebar-spacer" />
            <button
              className="icon-btn"
              title="Copy transcript"
              onClick={() => { window.termite.clipboard.writeText(transcript); toast('Transcript copied') }}
            >
              <IconCopy size={14} />
            </button>
            <button className="icon-btn" title="Close (Esc)" onClick={() => setOpenSession(null)}>
              <IconX size={14} />
            </button>
          </div>
          <div className="audit-detail-label">Everything sent and received in this session</div>
          <pre className="audit-detail-body audit-transcript select-text">
            {transcriptLoading ? 'Loading transcript…' : transcript.trim() || 'Nothing was recorded for this session.'}
          </pre>
        </div>
      )}

      {selected && (
        <div className="audit-detail-pane">
          <div className="audit-detail-head">
            <span className="audit-detail-title"><code>{selected.action}</code></span>
            <span className={`audit-outcome ${selected.outcome}`}>{selected.outcome}</span>
            <span className="titlebar-spacer" />
            <button
              className="icon-btn"
              title="Copy as JSON"
              onClick={() => {
                window.termite.clipboard.writeText(JSON.stringify(selected, null, 2))
                toast('Event copied')
              }}
            >
              <IconCopy size={14} />
            </button>
            <button className="icon-btn" title="Close (Esc)" onClick={() => setSelected(null)}>
              <IconX size={14} />
            </button>
          </div>
          <dl className="audit-detail-rows">
            <div><dt>When</dt><dd>{new Date(selected.at).toLocaleString()}<span className="hint"> · {new Date(selected.at).toISOString()}</span></dd></div>
            <div><dt>Who</dt><dd>{selected.actor ?? 'local user'}</dd></div>
            <div><dt>Action</dt><dd><code>{selected.action}</code></dd></div>
            <div><dt>Target</dt><dd>{selected.target ?? '—'}</dd></div>
            <div><dt>Event ID</dt><dd className="mono select-text">{selected.id}</dd></div>
          </dl>
          {/* The table truncates this to one line; the whole point of opening a
              row is to read a command or a path that did not fit. */}
          <div className="audit-detail-label">Detail</div>
          <pre className="audit-detail-body select-text">{selected.detail?.trim() || 'No further detail recorded.'}</pre>
        </div>
      )}
      </div>
    </div>
  )
}
