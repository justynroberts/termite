import type { Client, ClientChannel } from 'ssh2'
import { v4 as uuid } from 'uuid'
import type { Runbook, RunbookEvent, RunbookStep } from '../shared/types'
import type { Store } from './store'
import type { SSHManager } from './ssh/SSHManager'

interface ActiveRun {
  cancelled: boolean
  clients: Set<Client>
  channels: Set<ClientChannel>
  /** rejects the moment the run is cancelled — races pending connects */
  onCancel: Promise<never>
  triggerCancel: () => void
}

export const VARIABLE_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

/**
 * Substitute {{name}} placeholders with the values collected before the run.
 * Values are inserted verbatim — the author controls quoting in the command,
 * because only they know whether a placeholder sits inside quotes already.
 * A placeholder with no value refuses the run rather than silently running
 * a command with a hole in it.
 */
function substituteVariables(command: string, values: Record<string, string>): string {
  return command.replace(VARIABLE_RE, (_m, name: string) => {
    const v = values[name]
    if (v === undefined) throw new Error(`no value given for {{${name}}}`)
    return v
  })
}

/** Wrap a step command for the chosen remote interpreter. */
function wrapCommand(step: RunbookStep): string {
  const cmd = step.command
  if (step.shell === 'bash') {
    // single-quote escape for bash -lc
    return `bash -lc '${cmd.replace(/'/g, `'\\''`)}'`
  }
  if (step.shell === 'powershell') {
    // -EncodedCommand takes base64(UTF-16LE) — immune to quoting/newline issues
    const encoded = Buffer.from(cmd, 'utf16le').toString('base64')
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  }
  return cmd
}

/**
 * Executes runbooks: steps run in order; within a step, hosts run in
 * parallel or sequentially. Emits RunbookEvents for live UI updates.
 */
export class RunbookRunner {
  private runs = new Map<string, ActiveRun>()

  constructor(
    private store: Store,
    private ssh: SSHManager,
    private send: (event: RunbookEvent) => void
  ) {}

  /** Starts the run and returns its id immediately; execution continues async. */
  start(runbookId: string, values: Record<string, string> = {}): string {
    const stored = this.store.getRunbook(runbookId)
    if (!stored) throw new Error('Runbook not found')
    // substitution happens up front so a missing value refuses the whole run
    // before any host is touched, not halfway through a fleet
    const runbook: Runbook = {
      ...stored,
      steps: stored.steps.map((s) => ({ ...s, command: substituteVariables(s.command, values) }))
    }
    const runId = uuid()
    let triggerCancel = (): void => undefined
    const onCancel = new Promise<never>((_resolve, reject) => {
      triggerCancel = () => reject(new Error('cancelled'))
    })
    onCancel.catch(() => undefined) // consumed here so an unraced cancel never becomes an unhandled rejection
    const state: ActiveRun = { cancelled: false, clients: new Set(), channels: new Set(), onCancel, triggerCancel }
    this.runs.set(runId, state)
    void this.execute(runId, runbook, state)
    return runId
  }

  /** Runs still in flight. Restarting mid-run abandons it halfway across a fleet. */
  activeCount(): number {
    let live = 0
    for (const state of this.runs.values()) if (!state.cancelled) live++
    return live
  }

  cancel(runId: string): void {
    const state = this.runs.get(runId)
    if (!state) return
    state.cancelled = true
    state.triggerCancel() // aborts hosts still in the connecting phase immediately
    for (const ch of state.channels) {
      try {
        ch.close()
      } catch {
        /* already closed */
      }
    }
    for (const c of state.clients) c.end()
  }

  /**
   * The hosts a step targets: those named individually, plus every host
   * carrying any of its tags.
   *
   * Resolved at run time on purpose. "Run this against everything tagged
   * production" has to mean the fleet as it stands now, not as it stood when
   * the runbook was written — otherwise a host added later is quietly missed,
   * which is the failure mode tags exist to prevent.
   */
  private resolveTargets(step: RunbookStep): string[] {
    const targets = new Set(step.hostIds)
    const tags = step.targetTags ?? []
    if (tags.length > 0) {
      const wanted = new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))
      for (const host of this.store.listHosts()) {
        if (host.tags?.some((t) => wanted.has(t.trim().toLowerCase()))) targets.add(host.id)
      }
    }
    return [...targets]
  }

  private async execute(runId: string, runbook: Runbook, state: ActiveRun): Promise<void> {
    this.send({ runId, kind: 'run-start' })
    let runOk = true

    for (const step of runbook.steps) {
      if (state.cancelled) break

      const targets = this.resolveTargets(step)

      // A step that resolves to nothing used to pass silently: an empty target
      // list made `every` vacuously true. With tag targeting that is a trap —
      // a typo in a tag, or the last host losing it, would report a clean run
      // of a change that reached no machine at all.
      if (targets.length === 0) {
        const detail = step.targetTags?.length
          ? `no hosts are tagged ${step.targetTags.join(' or ')}`
          : 'no target hosts'
        this.send({ runId, kind: 'step-start', stepId: step.id, hostIds: [] })
        this.send({ runId, kind: 'step-done', stepId: step.id, ok: false, error: detail })
        runOk = false
        if (!step.continueOnError) break
        continue
      }

      // Resolved here rather than at save time, so the renderer shows the hosts
      // this run actually touched rather than the ones named when it was written.
      this.send({ runId, kind: 'step-start', stepId: step.id, hostIds: targets })

      const runHost = (hostId: string): Promise<boolean> => this.runOnHost(runId, step, hostId, state)

      let results: boolean[]
      if (step.parallel) {
        results = await Promise.all(targets.map(runHost))
      } else {
        results = []
        for (const hostId of targets) {
          if (state.cancelled) break
          const ok = await runHost(hostId)
          results.push(ok)
          // sequential mode stops at the first failing host unless continue-on-error
          if (!ok && !step.continueOnError) break
        }
      }

      const stepOk = results.length === targets.length && results.every(Boolean)
      this.send({ runId, kind: 'step-done', stepId: step.id, ok: stepOk, cancelled: state.cancelled })
      if (!stepOk) {
        runOk = false
        if (!step.continueOnError) break
      }
    }

    // hard teardown: no SSH connection may outlive its run, regardless of how it ended
    for (const ch of state.channels) {
      try {
        ch.close()
      } catch {
        /* already closed */
      }
    }
    state.channels.clear()
    for (const c of state.clients) {
      try {
        c.end()
        // if the socket doesn't close gracefully within 3s, sever it
        setTimeout(() => {
          try {
            ;(c as unknown as { destroy?: () => void }).destroy?.()
          } catch {
            /* gone */
          }
        }, 3000)
      } catch {
        /* already gone */
      }
    }
    state.clients.clear()

    this.send({ runId, kind: 'run-done', ok: runOk && !state.cancelled, cancelled: state.cancelled })
    this.runs.delete(runId)
  }

  private runOnHost(runId: string, step: RunbookStep, hostId: string, state: ActiveRun): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (ok: boolean, exitCode?: number, error?: string): void => {
        this.flushData()
        this.send({ runId, kind: 'host-done', stepId: step.id, hostId, exitCode, ok, error })
        resolve(ok)
      }

      this.send({ runId, kind: 'host-start', stepId: step.id, hostId })
      if (state.cancelled) return done(false, undefined, 'cancelled')

      // the race lets Cancel interrupt a host that is still connecting; if the
      // connection resolves after losing the race, close it instead of leaking it
      const connecting = this.ssh.connectForHost(hostId)
      let raceLost = false
      connecting.then(({ client }) => {
        if (raceLost) client.end()
      }).catch(() => undefined)

      Promise.race([connecting, state.onCancel])
        .then(({ client }) => {
          state.clients.add(client)
          const finish = (ok: boolean, code?: number, error?: string): void => {
            state.clients.delete(client)
            client.end()
            done(ok, code, error)
          }
          if (state.cancelled) return finish(false, undefined, 'cancelled')

          // pty merges stderr and keeps tools that expect a terminal happy
          client.exec(wrapCommand(step), { pty: true }, (err, channel) => {
            if (err) return finish(false, undefined, err.message)
            state.channels.add(channel)

            let timer: NodeJS.Timeout | undefined
            let timedOut = false
            if (step.timeoutSec && step.timeoutSec > 0) {
              timer = setTimeout(() => {
                timedOut = true
                this.queueData(runId, step.id, hostId,
                  `\r\n[termite] timeout after ${step.timeoutSec}s — closing channel\r\n`)
                channel.close()
              }, step.timeoutSec * 1000)
            }

            channel.on('data', (d: Buffer) =>
              this.queueData(runId, step.id, hostId, d.toString('utf8'))
            )
            channel.stderr?.on('data', (d: Buffer) =>
              this.queueData(runId, step.id, hostId, d.toString('utf8'))
            )
            channel.on('close', (code: number | null) => {
              if (timer) clearTimeout(timer)
              state.channels.delete(channel)
              // a null exit code means the command never reported success — it
              // was timed out, signal-killed, or the link dropped. That is a
              // failure; treating it as exit 0 let broken steps march on.
              if (timedOut) return finish(false, undefined, `timeout after ${step.timeoutSec}s`)
              if (state.cancelled) return finish(false, code ?? 130, 'cancelled')
              if (code === null) return finish(false, undefined, 'no exit status (killed or connection lost)')
              finish(code === 0, code)
            })
          })
        })
        .catch((err: Error) => {
          raceLost = true
          this.queueData(runId, step.id, hostId, `\r\n[termite] connection failed: ${err.message}\r\n`)
          done(false, undefined, err.message)
        })
    })
  }

  // ---- output batching: one IPC message per ~100ms per host, not per chunk ----
  private pendingData = new Map<string, RunbookEvent>()
  private flushTimer: NodeJS.Timeout | null = null

  private queueData(runId: string, stepId: string, hostId: string, text: string): void {
    const key = `${runId}:${stepId}:${hostId}`
    const pending = this.pendingData.get(key)
    if (pending) {
      pending.data = (pending.data ?? '') + text
    } else {
      this.pendingData.set(key, { runId, kind: 'data', stepId, hostId, data: text })
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushData(), 100)
    }
  }

  private flushData(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    for (const event of this.pendingData.values()) this.send(event)
    this.pendingData.clear()
  }
}
