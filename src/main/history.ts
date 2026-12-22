import { app } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { v4 as uuid } from 'uuid'
import type { HistoryEntry } from '../shared/types'

const MAX_ENTRIES = 3000
const MAX_COMMAND_LENGTH = 500

/**
 * Cross-host command history, recorded as lines are submitted in terminal
 * panes. Commands only — never output, and the renderer skips lines the
 * remote did not echo (password prompts), so secrets typed blind stay out.
 */
export class HistoryStore {
  private file: string
  private entries: HistoryEntry[] = []
  private saveTimer: NodeJS.Timeout | null = null

  constructor() {
    this.file = join(app.getPath('userData'), 'termite-history.json')
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
        if (Array.isArray(parsed)) this.entries = parsed.slice(0, MAX_ENTRIES)
      }
    } catch (err) {
      console.error('history load failed', err)
      try {
        renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {
        /* start empty either way */
      }
    }
  }

  /** Newest first. */
  list(): HistoryEntry[] {
    return this.entries
  }

  add(hostId: string, hostLabel: string, command: string): void {
    const cmd = command.trim()
    if (!cmd || cmd.length > MAX_COMMAND_LENGTH) return
    // a command repeated on the same host moves to the front instead of piling up
    const dup = this.entries.findIndex((e) => e.command === cmd && e.hostId === hostId)
    if (dup >= 0) this.entries.splice(dup, 1)
    this.entries.unshift({
      id: uuid(),
      hostId,
      hostLabel: String(hostLabel).slice(0, 64),
      command: cmd,
      at: Date.now()
    })
    if (this.entries.length > MAX_ENTRIES) this.entries.length = MAX_ENTRIES
    this.schedulePersist()
  }

  clear(): void {
    this.entries = []
    this.schedulePersist()
  }

  /** Debounced: typing a burst of commands is one write, not one per line. */
  private schedulePersist(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.persist()
    }, 2000)
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.persist()
  }

  private persist(): void {
    try {
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(this.entries), 'utf8')
      renameSync(tmp, this.file)
    } catch (err) {
      console.error('history persist failed', err)
    }
  }
}
