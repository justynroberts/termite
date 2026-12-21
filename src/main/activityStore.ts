import { app } from 'electron'
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, type WriteStream } from 'fs'
import { join } from 'path'
import { hostname, userInfo } from 'os'
import { v4 as uuid } from 'uuid'
import type { AuditEvent, SessionLogSummary } from '../shared/types'

const SAFE_ID = /^[0-9a-fA-F-]{8,64}$/
/** search never reads more than this much of any one transcript */
const SEARCH_READ_CAP = 512 * 1024

export class ActivityStore {
  private static readonly RETENTION_MS = 30 * 24 * 60 * 60 * 1000
  private readonly root = join(app.getPath('userData'), 'activity')
  private readonly logDir = join(this.root, 'sessions')
  private readonly indexPath = join(this.root, 'sessions.json')
  private readonly auditPath = join(this.root, 'audit.jsonl')
  private sessions: SessionLogSummary[]
  private readonly actor = `${userInfo().username}@${hostname()}`
  private lastPrune = 0
  private readonly streams = new Map<string, WriteStream>()

  constructor() {
    mkdirSync(this.logDir, { recursive: true })
    try { this.sessions = JSON.parse(readFileSync(this.indexPath, 'utf8')) } catch { this.sessions = [] }
    this.prune()
  }

  start(id: string, hostId: string, hostLabel: string): void {
    this.sessions.unshift({ id, hostId, hostLabel, startedAt: Date.now(), bytes: 0 })
    this.persist()
    this.audit('session.connect', hostLabel, undefined, 'ok')
  }

  /**
   * Append to a session's transcript.
   *
   * Called for every chunk the remote sends, which for an interactive session
   * means once per echoed keystroke. It used to be `appendFileSync`, so each
   * character cost an open/write/close in the main process — on the same thread
   * that has to forward the byte to the renderer. Writes now go through a
   * per-session stream that buffers and flushes on its own.
   */
  append(id: string, text: string): void {
    if (!SAFE_ID.test(id)) return
    let stream = this.streams.get(id)
    if (!stream) {
      stream = createWriteStream(join(this.logDir, `${id}.log`), { flags: 'a' })
      // A transcript that cannot be written is not worth taking the app down for.
      stream.on('error', () => this.streams.delete(id))
      this.streams.set(id, stream)
    }
    stream.write(text)
    const item = this.sessions.find((entry) => entry.id === id)
    if (item) item.bytes += Buffer.byteLength(text)
  }

  /** Close a session's transcript stream, flushing whatever is still buffered. */
  private closeStream(id: string): void {
    const stream = this.streams.get(id)
    if (!stream) return
    this.streams.delete(id)
    stream.end()
  }

  /** Flush every open transcript — called before the app quits or reads. */
  flush(): void {
    for (const id of [...this.streams.keys()]) this.closeStream(id)
  }

  end(id: string, outcome: AuditEvent['outcome'] = 'ok'): void {
    this.closeStream(id)
    const item = this.sessions.find((entry) => entry.id === id)
    if (!item || item.endedAt) return
    item.endedAt = Date.now()
    this.persist()
    this.audit('session.disconnect', item.hostLabel, undefined, outcome)
  }

  list(query = ''): SessionLogSummary[] {
    this.flush()
    const needle = query.trim().toLowerCase()
    if (!needle) return this.sessions.slice(0, 500)
    return this.sessions
      .filter((item) =>
        item.hostLabel.toLowerCase().includes(needle) ||
        this.read(item.id, SEARCH_READ_CAP).toLowerCase().includes(needle)
      )
      .slice(0, 500)
  }

  read(id: string, cap?: number): string {
    if (!SAFE_ID.test(id)) return ''
    this.closeStream(id)
    const path = join(this.logDir, `${id}.log`)
    try {
      if (!existsSync(path)) return ''
      if (cap) {
        const size = statSync(path).size
        if (size > cap) return '' // skip huge transcripts during search instead of stalling
      }
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }

  audit(action: string, target?: string, detail?: string, outcome: AuditEvent['outcome'] = 'info'): void {
    this.prune()
    const event: AuditEvent = {
      id: uuid(),
      at: Date.now(),
      actor: this.actor,
      action: action.slice(0, 64),
      target: target?.slice(0, 256),
      detail: detail?.slice(0, 1024),
      outcome
    }
    try {
      appendFileSync(this.auditPath, JSON.stringify(event) + '\n')
    } catch {
      /* never fatal */
    }
  }

  listAudit(query = ''): AuditEvent[] {
    this.prune()
    if (!existsSync(this.auditPath)) return []
    const needle = query.trim().toLowerCase()
    return readFileSync(this.auditPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as AuditEvent)
      .filter((item) => !needle || JSON.stringify(item).toLowerCase().includes(needle)).reverse().slice(0, 1000)
  }

  private persist(): void {
    try {
      const tmp = `${this.indexPath}.tmp`
      writeFileSync(tmp, JSON.stringify(this.sessions.slice(0, 2000), null, 2))
      renameSync(tmp, this.indexPath)
    } catch {
      /* index write is best-effort */
    }
  }

  /** Hourly: enforce the 30-day retention on the audit trail AND the transcripts. */
  private prune(): void {
    const now = Date.now()
    if (now - this.lastPrune < 60 * 60 * 1000) return
    this.lastPrune = now
    const cutoff = now - ActivityStore.RETENTION_MS

    // audit trail
    try {
      if (existsSync(this.auditPath)) {
        const retained = readFileSync(this.auditPath, 'utf8').split(/\r?\n/).filter(Boolean).filter((line) => {
          try { return (JSON.parse(line) as AuditEvent).at >= cutoff } catch { return false }
        })
        writeFileSync(this.auditPath, retained.length ? `${retained.join('\n')}\n` : '')
      }
    } catch {
      /* best effort */
    }

    // session transcripts: drop index entries past retention, delete their logs,
    // and sweep orphaned .log files the index no longer knows about
    try {
      const expired = this.sessions.filter((s) => (s.endedAt ?? s.startedAt) < cutoff)
      if (expired.length) {
        this.sessions = this.sessions.filter((s) => (s.endedAt ?? s.startedAt) >= cutoff)
        this.persist()
      }
      const live = new Set(this.sessions.map((s) => `${s.id}.log`))
      for (const file of readdirSync(this.logDir)) {
        if (!file.endsWith('.log')) continue
        if (live.has(file)) continue
        try {
          if (statSync(join(this.logDir, file)).mtimeMs < cutoff) unlinkSync(join(this.logDir, file))
        } catch {
          /* skip */
        }
      }
      for (const s of expired) {
        try { unlinkSync(join(this.logDir, `${s.id}.log`)) } catch { /* already gone */ }
      }
    } catch {
      /* best effort */
    }
  }
}
