// Share a terminal via tmux: start (or join) a named tmux session on the host,
// and hand the second person a plain `ssh … tmux attach` command. No relay, no
// third-party service — tmux on the host does all the work, so this works with
// nothing but ordinary SSH access.
import { useEffect, useState, type JSX } from 'react'
import type { Host, TmuxInfo } from '../../../shared/types'
import { useApp } from '../state'
import { IconCopy, IconUsers } from '../icons'

const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

interface Props {
  host: Host
  /** live session on the same host, used to probe tmux without reconnecting */
  sessionId?: string
  onClose: () => void
}

export default function ShareSessionModal({ host, sessionId, onClose }: Props): JSX.Element {
  const { openTerminal, toast } = useApp()
  const [info, setInfo] = useState<TmuxInfo | 'loading' | 'error'>('loading')
  const [name, setName] = useState('pair')

  useEffect(() => {
    let stale = false
    if (!sessionId) {
      setInfo('error')
      return
    }
    window.termite.ssh
      .tmuxInfo(sessionId)
      .then((result) => {
        if (!stale) setInfo(result)
      })
      .catch(() => {
        if (!stale) setInfo('error')
      })
    return () => {
      stale = true
    }
  }, [sessionId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const validName = NAME_RE.test(name)
  const sshTarget = `${host.username}@${host.hostname}`
  const portArg = host.port && host.port !== 22 ? `-p ${host.port} ` : ''
  // Must match the server the app starts: dedicated socket, pinned tmpdir
  // (see the ssh:connect handler for why).
  const joinCmd = (session: string, readOnly = false): string =>
    `ssh ${portArg}${sshTarget} -t "env TMUX_TMPDIR=/tmp tmux -L termite attach ${readOnly ? '-r ' : ''}-t ${session}"`

  const copy = (text: string): void => {
    void navigator.clipboard
      .writeText(text)
      .then(() => toast('Join command copied'))
      .catch(() => toast('Could not copy to clipboard', 'error'))
  }

  const attach = (session: string): void => {
    openTerminal(host, session)
    onClose()
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width: 520 }}>
        <div className="modal-header">
          <IconUsers size={16} /> Share session — {host.label}
        </div>
        <div className="modal-body">
          {info === 'loading' && <p className="share-note">Checking for tmux on {host.label}…</p>}
          {info === 'error' && (
            <p className="share-note">
              Couldn’t probe the host. The terminal needs to be connected to share from here.
            </p>
          )}
          {info !== 'loading' && info !== 'error' && !info.available && (
            <p className="share-note">
              <strong>tmux isn’t installed on this host.</strong> Shared sessions run inside tmux —
              install it first (e.g. <code className="inline">apt install tmux</code> /{' '}
              <code className="inline">dnf install tmux</code> /{' '}
              <code className="inline">brew install tmux</code>), then share again.
            </p>
          )}
          {info !== 'loading' && info !== 'error' && info.available && (
            <>
              <p className="share-note">
                The session runs inside tmux ({info.version}) on the host, so anyone who can SSH in
                as <code className="inline">{sshTarget}</code> can attach to the same live terminal —
                and it survives your own disconnects too.
              </p>
              <div className="form-grid">
                <label>Session name</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="pair"
                  spellCheck={false}
                />
              </div>
              {!validName && <p className="share-note share-warn">Letters, digits, - and _ only (max 32)</p>}
              {validName && (
                <div className="share-cmds">
                  <div className="share-cmd">
                    <code>{joinCmd(name)}</code>
                    <button className="icon-btn" title="Copy join command" onClick={() => copy(joinCmd(name))}>
                      <IconCopy size={13} />
                    </button>
                  </div>
                  <div className="share-cmd">
                    <code>{joinCmd(name, true)}</code>
                    <button
                      className="icon-btn"
                      title="Copy read-only join command (watch, can't type)"
                      onClick={() => copy(joinCmd(name, true))}
                    >
                      <IconCopy size={13} />
                    </button>
                  </div>
                  <span className="share-hint">
                    First command joins with full control; second is watch-only. On another machine
                    running Termite, add this host and use Share → Attach instead.
                  </span>
                </div>
              )}
              {info.sessions.length > 0 && (
                <div className="share-existing">
                  <span className="share-existing-title">Shared sessions already on this host</span>
                  {info.sessions.map((s) => (
                    <div key={s.name} className="share-session-row">
                      <code className="inline">{s.name}</code>
                      <span className="share-meta">
                        {s.attachedClients} attached client{s.attachedClients === 1 ? '' : 's'}
                      </span>
                      <button className="btn" onClick={() => attach(s.name)}>
                        Attach
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>
            Close
          </button>
          {info !== 'loading' && info !== 'error' && info.available && (
            <button className="btn primary" disabled={!validName} onClick={() => attach(name)}>
              Start shared session
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
