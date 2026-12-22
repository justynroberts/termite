import { app, shell } from 'electron'
import { createWriteStream, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, type WriteStream } from 'fs'
import { join } from 'path'
import { v4 as uuid } from 'uuid'
import type { RecordingEntry } from '../shared/types'
import type { SSHManager } from './ssh/SSHManager'
import type { Store } from './store'

const SAFE_ID = /^[0-9a-fA-F-]{8,64}$/

interface ActiveRecording {
  id: string
  sessionId: string
  startedAt: number
  stream: WriteStream
  bytes: number
}

/**
 * Captures terminal sessions as asciinema cast v2 files (one JSON event per
 * line with an elapsed timestamp) in a recordings directory under userData.
 * The cast is an internal intermediate: the renderer replays it into an
 * offscreen terminal and encodes the video, which is saved next to the cast.
 * Everything stays local — nothing here talks to the network.
 */
export class RecordingManager {
  private readonly root = join(app.getPath('userData'), 'recordings')
  private readonly indexPath = join(this.root, 'recordings.json')
  private entries: RecordingEntry[]
  private active = new Map<string, ActiveRecording>()
  private bySession = new Map<string, string>()

  constructor(private store: Store, private ssh: SSHManager) {
    mkdirSync(this.root, { recursive: true })
    try { this.entries = JSON.parse(readFileSync(this.indexPath, 'utf8')) } catch { this.entries = [] }
    // A crash mid-recording leaves an entry with no endedAt; close it out so the
    // list never shows a recording as live across app restarts.
    let dirty = false
    for (const e of this.entries) {
      if (!e.endedAt) {
        e.endedAt = this.castMtime(e.id) ?? e.startedAt
        dirty = true
      }
    }
    if (dirty) this.persist()
    this.sweepOrphans()

    ssh.on('session:output', (sessionId: string, text: string) => this.append(sessionId, text))
    ssh.on('session:resize', (sessionId: string, cols: number, rows: number) => this.resize(sessionId, cols, rows))
    ssh.on('session:closed', (sessionId: string) => {
      const recId = this.bySession.get(sessionId)
      if (recId) this.stop(recId)
    })
  }

  private castMtime(id: string): number | undefined {
    try { return statSync(this.castPath(id)).mtimeMs } catch { return undefined }
  }

  private castPath(id: string): string {
    return join(this.root, `${id}.cast`)
  }

  private entry(id: string): RecordingEntry {
    const e = this.entries.find((item) => item.id === id)
    if (!e) throw new Error('Recording not found')
    return e
  }

  /** elapsed seconds since the recording started, as asciinema writes it */
  private elapsed(rec: ActiveRecording): string {
    return ((Date.now() - rec.startedAt) / 1000).toFixed(3)
  }

  start(sessionId: string, cols: number, rows: number): RecordingEntry {
    if (!SAFE_ID.test(sessionId)) throw new Error('Invalid session id')
    if (this.bySession.has(sessionId)) throw new Error('This session is already being recorded')
    const hostId = this.ssh.getShellHostId(sessionId)
    const hostLabel = (hostId && this.store.getHostRaw(hostId)?.label) || 'session'
    const id = uuid()
    const stream = createWriteStream(this.castPath(id), { flags: 'w' })
    stream.on('error', () => {
      // A recording that cannot be written must never take the session down.
      this.active.delete(id)
      this.bySession.delete(sessionId)
    })
    const startedAt = Date.now()
    const header = {
      version: 2,
      width: cols,
      height: rows,
      timestamp: Math.floor(startedAt / 1000),
      title: hostLabel
    }
    stream.write(JSON.stringify(header) + '\n')
    const rec: ActiveRecording = { id, sessionId, startedAt, stream, bytes: 0 }
    this.active.set(id, rec)
    this.bySession.set(sessionId, id)
    const entry: RecordingEntry = { id, hostLabel, startedAt, cols, rows, bytes: 0 }
    this.entries.unshift(entry)
    this.persist()
    return entry
  }

  private append(sessionId: string, text: string): void {
    const recId = this.bySession.get(sessionId)
    if (!recId) return
    const rec = this.active.get(recId)
    if (!rec) return
    rec.stream.write(`[${this.elapsed(rec)},"o",${JSON.stringify(text)}]\n`)
    rec.bytes += Buffer.byteLength(text)
  }

  private resize(sessionId: string, cols: number, rows: number): void {
    const recId = this.bySession.get(sessionId)
    if (!recId) return
    const rec = this.active.get(recId)
    if (!rec) return
    rec.stream.write(`[${this.elapsed(rec)},"r","${cols}x${rows}"]\n`)
  }

  /** Finalise a recording: close the cast stream and stamp the entry. Idempotent. */
  stop(recId: string): RecordingEntry {
    const entry = this.entry(recId)
    const rec = this.active.get(recId)
    if (rec) {
      this.active.delete(recId)
      this.bySession.delete(rec.sessionId)
      rec.stream.end()
      entry.endedAt = Date.now()
      entry.bytes = rec.bytes
      this.persist()
    }
    return entry
  }

  isRecording(sessionId: string): string | undefined {
    return this.bySession.get(sessionId)
  }

  list(): RecordingEntry[] {
    return this.entries.slice(0, 500)
  }

  readCast(recId: string): string {
    this.entry(recId) // validates the id against the index, not a path
    return readFileSync(this.castPath(recId), 'utf8')
  }

  saveVideo(recId: string, data: Uint8Array, ext: string): RecordingEntry {
    if (ext !== 'mp4' && ext !== 'webm') throw new Error('Unsupported video format')
    const entry = this.entry(recId)
    const file = `${recId}.${ext}`
    writeFileSync(join(this.root, `${file}.tmp`), data)
    renameSync(join(this.root, `${file}.tmp`), join(this.root, file))
    // a re-render may switch formats — drop the stale other-format file
    if (entry.videoFile && entry.videoFile !== file) {
      try { unlinkSync(join(this.root, entry.videoFile)) } catch { /* already gone */ }
    }
    entry.videoFile = file
    this.persist()
    return entry
  }

  delete(recId: string): void {
    const entry = this.entry(recId)
    if (this.active.has(recId)) this.stop(recId)
    try { unlinkSync(this.castPath(recId)) } catch { /* already gone */ }
    if (entry.videoFile) {
      try { unlinkSync(join(this.root, entry.videoFile)) } catch { /* already gone */ }
    }
    this.entries = this.entries.filter((item) => item.id !== recId)
    this.persist()
  }

  reveal(recId: string): void {
    const entry = this.entry(recId)
    const target = entry.videoFile ? join(this.root, entry.videoFile) : this.castPath(recId)
    shell.showItemInFolder(target)
  }

  async play(recId: string): Promise<void> {
    const entry = this.entry(recId)
    if (!entry.videoFile) throw new Error('No video rendered yet')
    const err = await shell.openPath(join(this.root, entry.videoFile))
    if (err) throw new Error(err)
  }

  /** Flush every live recording — the app is quitting; leave no open files. */
  shutdown(): void {
    for (const id of [...this.active.keys()]) this.stop(id)
  }

  private persist(): void {
    try {
      const tmp = `${this.indexPath}.tmp`
      writeFileSync(tmp, JSON.stringify(this.entries.slice(0, 1000), null, 2))
      renameSync(tmp, this.indexPath)
    } catch {
      /* index write is best-effort */
    }
  }

  /** Startup sweep: files left behind by crashes or deleted index entries. */
  private sweepOrphans(): void {
    try {
      const known = new Set(this.entries.flatMap((e) => [`${e.id}.cast`, e.videoFile ?? '']))
      for (const file of readdirSync(this.root)) {
        if (file === 'recordings.json' || known.has(file)) continue
        if (!/\.(cast|mp4|webm|tmp)$/.test(file)) continue
        try { unlinkSync(join(this.root, file)) } catch { /* skip */ }
      }
    } catch {
      /* best effort */
    }
  }
}
