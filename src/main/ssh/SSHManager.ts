import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2'
import { createHash } from 'crypto'
import { createServer, Socket, type Server } from 'net'
import { EventEmitter } from 'events'
import { v4 as uuid } from 'uuid'
import type { IPty } from '@lydell/node-pty'
import type { Host, PortForward } from '../../shared/types'
import { LOCAL_HOST_ID } from '../../shared/types'
import { resolveLocalShell } from './localShell'
import type { Store } from '../store'
import type { ActivityStore } from '../activityStore'

export interface ShellSession {
  sessionId: string
  hostId: string
  client: Client
  channel: ClientChannel
  /** ring buffer of recent output for AI context */
  recentOutput: string[]
  /** running total of recentOutput lengths, so trimming is not O(n) per chunk */
  recentBytes: number
  /** Output received before the renderer subscribes to this new session. */
  pendingOutput: string[]
  subscribed: boolean
}

/** A shell on this machine, in a PTY. Shares the session id space with SSH. */
interface LocalSession {
  sessionId: string
  pty: IPty
  recentOutput: string[]
  recentBytes: number
  pendingOutput: string[]
  subscribed: boolean
  /** set by closeShell, so a tab closed by the user is not reported as a crash */
  closing: boolean
  /** resolves shutdownLocals' wait once the pty has reported its exit */
  exited?: () => void
}

export interface SftpSession {
  sftpId: string
  hostId: string
  client: Client
  sftp: SFTPWrapper
  alive: boolean
}

interface ActiveForward {
  forward: PortForward
  client: Client
  server?: Server
  sockets: Set<Socket>
  retries: number
  retryTimer?: NodeJS.Timeout
  stopped?: boolean
}

const FORWARD_MAX_RETRIES = 6

export interface HostKeyPrompt {
  host: string
  fingerprint: string
  known?: string
}

/**
 * Owns all ssh2 connections. One Client per shell/sftp session (simple + robust);
 * jump hosts are chained via forwardOut.
 */
export class SSHManager extends EventEmitter {
  private shells = new Map<string, ShellSession>()
  private locals = new Map<string, LocalSession>()
  private closedOutput = new Map<string, string>()
  private sftps = new Map<string, SftpSession>()
  private forwards = new Map<string, ActiveForward>()

  constructor(private store: Store, private activity?: ActivityStore) {
    super()
  }

  // ------------------------------------------------------------------
  // connection building
  // ------------------------------------------------------------------

  private async buildConfig(host: Host): Promise<ConnectConfig> {
    const cfg: ConnectConfig = {
      host: host.hostname,
      port: host.port || 22,
      username: host.username,
      readyTimeout: 45000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
        this.verifyHostKey(host, key)
          .then(verify)
          .catch(() => verify(false))
      }
    }
    if (host.authMethod === 'password') {
      cfg.password = host.password ?? ''
      // also handle keyboard-interactive servers
      cfg.tryKeyboard = true
    } else if (host.authMethod === 'key' && host.keyId) {
      const key = this.store.getKeyRaw(host.keyId)
      if (!key?.privateKey) throw new Error(`SSH key not found for host ${host.label}`)
      cfg.privateKey = key.privateKey
      if (key.passphrase) cfg.passphrase = key.passphrase
    } else if (host.authMethod === 'agent') {
      cfg.agent = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK
    }
    return cfg
  }

  /** pending first-contact host key decisions, keyed by host:port */
  private hostKeyPrompts = new Map<string, Array<(ok: boolean) => void>>()

  private async verifyHostKey(host: Host, key: Buffer): Promise<boolean> {
    const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
    const id = `${host.hostname}:${host.port || 22}`
    const known = this.store.getKnownHost(id)
    if (!known) {
      // First contact: ask the user before trusting anything. A MITM on the very
      // first connection would otherwise be pinned permanently and silently.
      return new Promise<boolean>((resolve) => {
        const pending = this.hostKeyPrompts.get(id)
        if (pending) {
          // another session is already asking about this host — share the answer
          pending.push(resolve)
          return
        }
        this.hostKeyPrompts.set(id, [resolve])
        this.emit('hostkey:new', { host: id, fingerprint } satisfies HostKeyPrompt)
        // no UI answer (headless runbook, user walked away) → refuse after 60s
        setTimeout(() => this.answerHostKey(id, false, fingerprint, true), 60000)
      })
    }
    if (known.fingerprint === fingerprint) return true
    // mismatch — refuse and surface to UI
    this.emit('hostkey:mismatch', { host: id, fingerprint, known: known.fingerprint } satisfies HostKeyPrompt)
    return false
  }

  /**
   * Turn off Nagle's algorithm on the SSH socket.
   *
   * A keystroke is a packet of a few bytes. Nagle holds a small write back until
   * the previous packet has been acknowledged, and the far end's delayed-ACK
   * timer then sits on that acknowledgement — so an interactive session pays tens
   * of milliseconds per character while bulk transfers, whose packets are already
   * full, notice nothing. It is the classic reason a terminal "feels slow to type
   * in" but copies files at full speed.
   *
   * OpenSSH sets TCP_NODELAY on interactive sessions for this reason. ssh2
   * exposes `setNoDelay` but never calls it, so without this every Termite
   * session was running with Nagle on.
   *
   * A client reached through a jump host is tunnelled over a channel rather than
   * a socket; ssh2 ignores the call there, and the jump host's own client picks
   * it up when it connects.
   */
  private setInteractive(client: Client): void {
    try {
      client.setNoDelay(true)
    } catch {
      // Older ssh2, or a transport with no underlying socket.
    }
  }

  /** Resolve a pending first-contact prompt. Trusting records the pin. */
  answerHostKey(id: string, trust: boolean, fingerprint: string, fromTimeout = false): void {
    const pending = this.hostKeyPrompts.get(id)
    if (!pending) return
    this.hostKeyPrompts.delete(id)
    if (trust) this.store.saveKnownHost({ host: id, fingerprint, addedAt: Date.now() })
    if (fromTimeout && pending.length) this.emit('hostkey:timeout', { host: id })
    for (const resolve of pending) resolve(trust)
  }

  /** Connect a Client, chaining through the jump host if configured. */
  private connectClient(host: Host, depth = 0): Promise<Client> {
    if (depth > 3) return Promise.reject(new Error('Jump host chain too deep'))

    return new Promise((resolve, reject) => {
      const interactive = (c: Client): void => this.setInteractive(c)
      const attempt = async (): Promise<void> => {
        const cfg = await this.buildConfig(host)
        const client = new Client()
        let settled = false
        let jumpToClean: Client | null = null

        // Single permanent error listener: rejects during the handshake, and
        // swallows late socket errors afterwards. An 'error' event on an
        // EventEmitter with no listener is a fatal exception in the main
        // process — one dropped connection must never take the whole app down.
        client.on('error', (err: Error) => {
          if (!settled) {
            settled = true
            jumpToClean?.end()
            reject(err)
          } else {
            this.emit('client:error', { host: host.label, error: err.message })
          }
        })

        client.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
          // Answer only the typical single password prompt. Blindly answering
          // every prompt would also feed the password to 2FA/verification
          // prompts — fail those instead of leaking the password into them.
          if (prompts.length === 1 && /pass(word|phrase)?/i.test(prompts[0]?.prompt ?? '')) {
            finish([host.password ?? ''])
          } else {
            finish([])
          }
        })

        if (host.jumpHostId) {
          const jumpHost = this.store.getHostRaw(host.jumpHostId)
          if (!jumpHost) return reject(new Error('Jump host not found'))
          const jumpClient = await this.connectClient(jumpHost, depth + 1)
          // if the target connection never comes up, don't leak the jump connection
          jumpToClean = jumpClient
          // forwardOut has no timeout of its own: if the bastion never answers,
          // nothing below ever runs and the connect promise would hang forever
          const forwardTimer = setTimeout(() => {
            if (!settled) {
              settled = true
              jumpClient.end()
              reject(new Error(`Jump host ${jumpHost.label}: timed out opening channel to ${host.hostname}`))
            }
          }, 30000)
          jumpClient.forwardOut('127.0.0.1', 0, host.hostname, host.port || 22, (err, stream) => {
            clearTimeout(forwardTimer)
            if (settled) {
              jumpClient.end()
              return
            }
            if (err) {
              jumpClient.end()
              settled = true
              reject(err)
              return
            }
            client
              .on('ready', () => {
                interactive(client)
                client.on('close', () => jumpClient.end())
                if (!settled) {
                  settled = true
                  resolve(client)
                }
              })
              .connect({ ...cfg, sock: stream, host: undefined })
          })
        } else {
          client
            .on('ready', () => {
              interactive(client)
              if (!settled) {
                settled = true
                resolve(client)
              }
            })
            .connect(cfg)
        }
      }
      attempt().catch(reject)
    })
  }

  /** One-off client connection for a host (runbooks, ad-hoc exec). Caller must end() it. */
  async connectForHost(hostId: string): Promise<{ client: Client; host: Host }> {
    const host = this.store.getHostRaw(hostId)
    if (!host) throw new Error('Host not found')
    const client = await this.connectClient(host)
    return { client, host }
  }

  // ------------------------------------------------------------------
  // shell sessions
  // ------------------------------------------------------------------

  /**
   * `command` runs that command in a PTY instead of the login shell — used for
   * tmux shared sessions. Built only in the main process from validated parts,
   * never passed through from the renderer verbatim.
   */
  async openShell(hostId: string, cols: number, rows: number, command?: string): Promise<string> {
    if (hostId === LOCAL_HOST_ID) {
      if (command) throw new Error('Local terminals cannot run a shared session')
      return this.openLocal(cols, rows)
    }
    const host = this.store.getHostRaw(hostId)
    if (!host) throw new Error('Host not found')
    const sessionId = uuid()
    this.emit('session:status', { sessionId, hostId, hostLabel: host.label, status: 'connecting' })

    try {
      const client = await this.connectClient(host)
      const pty = { term: 'xterm-256color', cols, rows }
      const channel = await new Promise<ClientChannel>((resolve, reject) => {
        if (command) {
          client.exec(command, { pty }, (err, stream) => (err ? reject(err) : resolve(stream)))
        } else {
          client.shell(pty, (err, stream) => (err ? reject(err) : resolve(stream)))
        }
      })

      const session: ShellSession = { sessionId, hostId, client, channel, recentOutput: [], recentBytes: 0, pendingOutput: [], subscribed: false }
      this.shells.set(sessionId, session)
      this.store.touchHost(hostId)
      this.activity?.start(sessionId, hostId, host.label)

      channel.on('data', (data: Buffer) => {
        const text = data.toString('utf8')
        if (!session.subscribed) session.pendingOutput.push(text)
        this.activity?.append(sessionId, text)
        // raw tap for session recording — fires for every chunk, subscribed or not
        this.emit('session:output', sessionId, text)
        // Keep roughly the last 64KB for AI context. The length is carried as a
        // running total: summing the array on every chunk re-walked tens of
        // thousands of entries per keystroke, since an echoed character arrives
        // as its own one-character chunk.
        session.recentOutput.push(text)
        session.recentBytes += text.length
        while (session.recentBytes > 65536) {
          session.recentBytes -= session.recentOutput.shift()?.length ?? 0
        }
        if (session.subscribed) this.emit('session:data', sessionId, data)
      })
      channel.stderr?.on('data', (data: Buffer) => {
        const text = data.toString('utf8')
        if (!session.subscribed) session.pendingOutput.push(text)
        this.activity?.append(sessionId, text)
        this.emit('session:output', sessionId, text)
        if (session.subscribed) this.emit('session:data', sessionId, data)
      })
      // 'exit' only arrives when the remote shell ends on its own (user typed
      // `exit`, shell crashed). A dropped network link never delivers it, which
      // is how the renderer tells deliberate logouts from failures to reconnect.
      let sawExit = false
      let exitCode: number | undefined
      channel.on('exit', (code: number | null) => {
        sawExit = true
        exitCode = code ?? undefined
      })
      channel.on('close', () => {
        // lets the recorder finalise its cast file instead of leaving it open
        this.emit('session:closed', sessionId)
        this.closedOutput.set(sessionId, session.pendingOutput.join(''))
        setTimeout(() => this.closedOutput.delete(sessionId), 60000)
        this.activity?.end(sessionId, sawExit ? 'ok' : 'error')
        this.emit('session:status', {
          sessionId, hostId, hostLabel: host.label, status: 'disconnected', clean: sawExit, exitCode
        })
        this.shells.delete(sessionId)
        client.end()
      })
      client.on('error', (err) => {
        this.activity?.end(sessionId, 'error')
        this.emit('session:status', {
          sessionId, hostId, hostLabel: host.label, status: 'error', error: err.message
        })
      })

      this.emit('session:status', { sessionId, hostId, hostLabel: host.label, status: 'connected' })
      return sessionId
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.emit('session:status', { sessionId, hostId, hostLabel: host.label, status: 'error', error: message })
      throw new Error(message)
    }
  }

  /**
   * A shell on this machine. node-pty is loaded here rather than at the top of
   * the file: it is the app's one native module, and if it cannot load (a
   * platform package missing from a build) SSH must keep working and the local
   * tab must say why, instead of the main process failing to start.
   */
  private async openLocal(cols: number, rows: number): Promise<string> {
    const host = this.store.getHostRaw(LOCAL_HOST_ID)!
    const sessionId = uuid()
    const status = (extra: Record<string, unknown>): void => {
      this.emit('session:status', { sessionId, hostId: LOCAL_HOST_ID, hostLabel: host.label, ...extra })
    }
    status({ status: 'connecting' })
    try {
      // require, not import(): the main bundle is CommonJS, and require is the
      // path Electron's asar support handles for native modules
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { spawn } = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
      const spec = resolveLocalShell(this.store.getSettings().localShell)
      const pty = spawn(spec.file, spec.args, {
        name: 'xterm-256color',
        cols: Math.max(2, cols),
        rows: Math.max(2, rows),
        cwd: spec.cwd,
        env: spec.env
      })
      const session: LocalSession = {
        sessionId, pty, recentOutput: [], recentBytes: 0, pendingOutput: [], subscribed: false, closing: false
      }
      this.locals.set(sessionId, session)
      this.activity?.start(sessionId, LOCAL_HOST_ID, host.label)

      // node-pty's native side is built with C++ exceptions: anything thrown in
      // these callbacks (e.g. sending to a window destroyed during quit) turns
      // into an uncaught C++ throw and aborts the whole app. So they never throw.
      pty.onData((text) => {
        try {
          this.onLocalData(session, text)
        } catch (err) {
          console.error('[local] data handler failed', err)
        }
      })
      // A local shell only ends because it exited or was closed: there is no
      // link to drop. So every end is "clean", which lets a split pane collapse
      // on `exit` exactly as it does for SSH, and never triggers reconnect.
      pty.onExit(({ exitCode }) => {
        this.locals.delete(sessionId)
        try {
          this.emit('session:closed', sessionId)
          this.closedOutput.set(sessionId, session.pendingOutput.join(''))
          setTimeout(() => this.closedOutput.delete(sessionId), 60000).unref?.()
          this.activity?.end(sessionId, session.closing || exitCode === 0 ? 'ok' : 'error')
          status({ status: 'disconnected', clean: true, exitCode })
        } catch (err) {
          console.error('[local] exit handler failed', err)
        }
        session.exited?.()
      })
      status({ status: 'connected' })
      return sessionId
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      status({ status: 'error', error: message })
      throw new Error(message)
    }
  }

  private onLocalData(session: LocalSession, text: string): void {
    const { sessionId } = session
    if (!session.subscribed) session.pendingOutput.push(text)
    this.activity?.append(sessionId, text)
    this.emit('session:output', sessionId, text)
    session.recentOutput.push(text)
    session.recentBytes += text.length
    while (session.recentBytes > 65536) {
      session.recentBytes -= session.recentOutput.shift()?.length ?? 0
    }
    if (session.subscribed) this.emit('session:data', sessionId, text)
  }

  write(sessionId: string, data: string): void {
    const local = this.locals.get(sessionId)
    if (local) {
      try {
        local.pty.write(data)
      } catch {
        /* exited between lookup and write — onExit handles cleanup */
      }
      return
    }
    const s = this.shells.get(sessionId)
    if (!s) return
    try {
      if (s.channel.writable) s.channel.write(data)
    } catch {
      /* channel died between lookup and write — the close event handles cleanup */
    }
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const local = this.locals.get(sessionId)
    if (local) {
      try {
        local.pty.resize(Math.max(2, cols), Math.max(2, rows))
        this.emit('session:resize', sessionId, cols, rows)
      } catch {
        /* exited */
      }
      return
    }
    try {
      const s = this.shells.get(sessionId)
      if (!s) return
      s.channel.setWindow(rows, cols, 0, 0)
      this.emit('session:resize', sessionId, cols, rows)
    } catch {
      /* ignore resize on a dead channel */
    }
  }

  /** Host id behind a live shell session (recordings label their entries from it). */
  getShellHostId(sessionId: string): string | undefined {
    if (this.locals.has(sessionId)) return LOCAL_HOST_ID
    return this.shells.get(sessionId)?.hostId
  }

  closeShell(sessionId: string): void {
    const local = this.locals.get(sessionId)
    if (local) {
      local.closing = true
      try {
        local.pty.kill()
      } catch {
        /* already gone */
      }
      return
    }
    const s = this.shells.get(sessionId)
    if (s) {
      try {
        s.channel.close()
      } catch {
        /* already closed */
      }
      s.client.end()
      this.shells.delete(sessionId)
    }
  }

  getRecentOutput(sessionId: string): string {
    const local = this.locals.get(sessionId)
    if (local) return local.recentOutput.join('')
    const s = this.shells.get(sessionId)
    if (!s) return ''
    return s.recentOutput.join('')
  }

  subscribe(sessionId: string): string {
    const session = this.shells.get(sessionId) ?? this.locals.get(sessionId)
    if (session) {
      session.subscribed = true
      return session.pendingOutput.splice(0).join('')
    }
    const closed = this.closedOutput.get(sessionId) ?? ''
    this.closedOutput.delete(sessionId)
    return closed
  }

  /** Run a one-off command on an existing session's host (new exec channel). */
  exec(sessionId: string, command: string, timeoutMs = 15000): Promise<{ stdout: string; stderr: string; code: number }> {
    const s = this.shells.get(sessionId)
    if (!s) return Promise.reject(new Error('Session not found'))
    return new Promise((resolve, reject) => {
      let settled = false
      let activeStream: ClientChannel | null = null
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          activeStream?.close()
        } catch {
          /* best effort */
        }
        reject(new Error('exec timeout'))
      }, timeoutMs)
      s.client.exec(command, (err, stream) => {
        if (err) {
          clearTimeout(timer)
          if (!settled) {
            settled = true
            reject(err)
          }
          return
        }
        activeStream = stream
        let stdout = ''
        let stderr = ''
        stream.on('data', (d: Buffer) => (stdout += d.toString()))
        stream.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
        stream.on('close', (code: number) => {
          clearTimeout(timer)
          if (!settled) {
            settled = true
            resolve({ stdout, stderr, code: code ?? 0 })
          }
        })
      })
    })
  }

  // ------------------------------------------------------------------
  // sftp
  // ------------------------------------------------------------------

  async openSftp(hostId: string): Promise<string> {
    const host = this.store.getHostRaw(hostId)
    if (!host) throw new Error('Host not found')
    const client = await this.connectClient(host)
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, s) => (err ? reject(err) : resolve(s)))
    })
    const sftpId = uuid()
    const session: SftpSession = { sftpId, hostId, client, sftp, alive: true }
    this.sftps.set(sftpId, session)
    client.on('close', () => {
      if (session.client === client) session.alive = false
    })
    return sftpId
  }

  /**
   * Returns the SFTP session, transparently reconnecting if the underlying
   * connection has dropped — a laptop sleep must not strand the file browser.
   */
  async ensureSftp(sftpId: string): Promise<SftpSession> {
    const s = this.sftps.get(sftpId)
    if (!s) throw new Error('SFTP session not found')
    if (s.alive) return s
    const host = this.store.getHostRaw(s.hostId)
    if (!host) throw new Error('Host not found')
    const client = await this.connectClient(host)
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, wrapper) => (err ? reject(err) : resolve(wrapper)))
    })
    s.client = client
    s.sftp = sftp
    s.alive = true
    client.on('close', () => {
      if (s.client === client) s.alive = false
    })
    return s
  }

  closeSftp(sftpId: string): void {
    const s = this.sftps.get(sftpId)
    if (s) {
      s.client.end()
      this.sftps.delete(sftpId)
    }
  }

  // ------------------------------------------------------------------
  // port forwarding
  // ------------------------------------------------------------------

  async startForward(forward: PortForward): Promise<void> {
    if (this.forwards.has(forward.id)) throw new Error('Forward already active')
    const host = this.store.getHostRaw(forward.hostId)
    if (!host) throw new Error('Host not found')
    const client = await this.connectClient(host)
    const active: ActiveForward = { forward, client, sockets: new Set(), retries: 0 }

    // handlers must read active.client, not a captured client — the connection
    // is swapped in place when a dropped tunnel reconnects
    if (forward.type === 'local') {
      const server = createServer((socket) => {
        active.sockets.add(socket)
        socket.on('error', () => socket.destroy())
        socket.on('close', () => active.sockets.delete(socket))
        active.client.forwardOut(socket.remoteAddress ?? '127.0.0.1', socket.remotePort ?? 0,
          forward.dstHost, forward.dstPort, (err, stream) => {
            if (err) return socket.destroy()
            socket.pipe(stream).pipe(socket)
          })
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(forward.srcPort, forward.srcHost || '127.0.0.1', () => resolve())
      })
      active.server = server
    } else if (forward.type === 'remote') {
      await this.setupRemoteForward(active)
    } else {
      // dynamic: minimal SOCKS5 (no-auth, CONNECT only)
      const server = createServer((socket) => {
        active.sockets.add(socket)
        socket.on('close', () => active.sockets.delete(socket))
        socket.once('data', (greeting) => {
          if (greeting[0] !== 0x05) return socket.destroy()
          socket.write(Buffer.from([0x05, 0x00])) // no auth
          socket.once('data', (req) => {
            if (req[0] !== 0x05 || req[1] !== 0x01) return socket.destroy()
            let dstHost = ''
            let dstPort = 0
            const atyp = req[3]
            if (atyp === 0x01) {
              dstHost = `${req[4]}.${req[5]}.${req[6]}.${req[7]}`
              dstPort = req.readUInt16BE(8)
            } else if (atyp === 0x03) {
              const len = req[4]
              dstHost = req.subarray(5, 5 + len).toString('utf8')
              dstPort = req.readUInt16BE(5 + len)
            } else {
              // IPv6 unsupported in minimal impl
              socket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
              return socket.destroy()
            }
            active.client.forwardOut('127.0.0.1', 0, dstHost, dstPort, (err, stream) => {
              if (err) {
                socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
                return socket.destroy()
              }
              socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
              socket.pipe(stream).pipe(socket)
            })
          })
        })
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(forward.srcPort, forward.srcHost || '127.0.0.1', () => resolve())
      })
      active.server = server
    }

    this.forwards.set(forward.id, active)
    this.watchForwardClient(active, host)
  }

  /** Re-establish remote → local listening on (a possibly new) connection. */
  private setupRemoteForward(active: ActiveForward): Promise<void> {
    const { forward } = active
    const client = active.client
    client.on('tcp connection', (_info, accept) => {
      const stream = accept()
      const socket = new Socket()
      active.sockets.add(socket)
      socket.connect(forward.dstPort, forward.dstHost || '127.0.0.1', () => {
        stream.pipe(socket).pipe(stream)
      })
      socket.on('error', () => stream.close())
      socket.on('close', () => active.sockets.delete(socket))
    })
    return new Promise<void>((resolve, reject) => {
      // default the remote bind to loopback — 0.0.0.0 would expose the tunneled
      // local service to the remote machine's whole network unless asked for
      client.forwardIn(forward.srcHost || '127.0.0.1', forward.srcPort, (err) =>
        err ? reject(err) : resolve()
      )
    })
  }

  /**
   * Auto-heal a dropped tunnel: reconnect with exponential backoff instead of
   * silently dying. Gives up (and tells the UI) after FORWARD_MAX_RETRIES.
   */
  private watchForwardClient(active: ActiveForward, host: Host): void {
    const { forward } = active

    const scheduleRetry = (): void => {
      if (active.stopped || this.forwards.get(forward.id) !== active) return
      if (active.retries >= FORWARD_MAX_RETRIES) {
        this.stopForward(forward.id)
        this.emit('forward:state', { id: forward.id, state: 'closed' })
        this.emit('forward:closed', forward.id)
        return
      }
      const delay = Math.min(30000, 1000 * 2 ** active.retries)
      active.retries++
      this.emit('forward:state', { id: forward.id, state: 'reconnecting', attempt: active.retries })
      active.retryTimer = setTimeout(() => {
        void (async () => {
          try {
            const next = await this.connectClient(host)
            if (active.stopped || this.forwards.get(forward.id) !== active) {
              next.end()
              return
            }
            active.client = next
            if (forward.type === 'remote') await this.setupRemoteForward(active)
            next.on('close', onClose)
            active.retries = 0
            this.emit('forward:state', { id: forward.id, state: 'restored' })
          } catch {
            scheduleRetry()
          }
        })()
      }, delay)
    }

    const onClose = (): void => {
      if (!active.stopped) scheduleRetry()
    }
    active.client.on('close', onClose)
  }

  /**
   * Called when the machine wakes from sleep. A suspend long enough to drop
   * the Wi-Fi association (and the NAT mapping with it) leaves every TCP
   * socket half-open: ssh2 would only notice once its keepalive window ran
   * out, ~45s of frozen terminal after the lid opens. Destroying the sockets
   * now makes the close/error events fire immediately, so the renderer's
   * auto-reconnect starts at wake instead. A short lid-bounce is left alone:
   * TCP retransmission usually survives it, and keepalive covers the rest.
   */
  handleResume(sleptMs: number): void {
    // tunnels get their retry budget back either way — the pre-sleep attempts
    // were burned against a network that did not exist
    for (const active of this.forwards.values()) active.retries = 0
    if (sleptMs < 30000) return
    for (const active of this.forwards.values()) {
      if (active.stopped || active.retryTimer) continue
      try {
        active.client.destroy() // fires 'close' → the existing heal path takes over
      } catch {
        /* already dead */
      }
    }
    for (const s of this.shells.values()) {
      try {
        s.client.destroy()
      } catch {
        /* already dead */
      }
    }
    for (const s of this.sftps.values()) {
      try {
        s.client.destroy()
      } catch {
        /* already dead */
      }
    }
  }

  stopForward(id: string): void {
    const active = this.forwards.get(id)
    if (!active) return
    active.stopped = true
    if (active.retryTimer) clearTimeout(active.retryTimer)
    active.server?.close()
    for (const sock of active.sockets) sock.destroy()
    active.client.end()
    this.forwards.delete(id)
  }

  /** Live terminal sessions — what an update restart would disconnect. */
  activeShellCount(): number {
    return this.shells.size + this.locals.size
  }

  listActiveForwards(): string[] {
    return [...this.forwards.keys()]
  }

  /**
   * Kill every local shell and wait (bounded) for each to report its exit.
   * Quitting with a pty still alive lets node-pty's exit callback fire while
   * Node tears the environment down, which aborts the app (SIGABRT).
   */
  async shutdownLocals(timeoutMs = 1500): Promise<void> {
    const waits = [...this.locals.values()].map(
      (session) =>
        new Promise<void>((resolve) => {
          session.exited = resolve
          session.closing = true
          try {
            session.pty.kill()
          } catch {
            resolve()
          }
        })
    )
    if (waits.length === 0) return
    await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, timeoutMs))])
  }

  get hasLocalShells(): boolean {
    return this.locals.size > 0
  }

  shutdown(): void {
    for (const id of [...this.shells.keys(), ...this.locals.keys()]) this.closeShell(id)
    for (const id of [...this.sftps.keys()]) this.closeSftp(id)
    for (const id of [...this.forwards.keys()]) this.stopForward(id)
  }
}
