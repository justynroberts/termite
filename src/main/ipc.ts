import { BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { homedir } from 'os'
import { readFileSync } from 'fs'
import { v4 as uuid } from 'uuid'
import type { AIRequest, AppSettings, Host, PortForward, Runbook, SSHKey, Snippet, TmuxInfo } from '../shared/types'
import { RunbookRunner } from './runbooks'
import { HistoryStore } from './history'
import { Store } from './store'
import { SSHManager } from './ssh/SSHManager'
import { ActivityStore } from './activityStore'
import { RecordingManager } from './recordings'
import {
  localList, sftpChmod, sftpDelete, sftpDownload, sftpDownloadDir, sftpList,
  sftpMkdir, sftpRealpath, sftpRename, sftpUpload, sftpUploadDir
} from './ssh/sftpOps'
import { generateSSHKey } from './keygen'
import { runAI, testAI } from './ai'
import { importSSHConfig } from './sshConfigImport'
import { checkForUpdatesNow, type UpdateActivity } from './updater'

export function registerIpc(
  store: Store,
  ssh: SSHManager,
  activity: ActivityStore,
  recordings: RecordingManager,
  getWindow: () => BrowserWindow | null
): { getUpdateActivity: () => UpdateActivity; flushHistory: () => void } {
  const send = (channel: string, ...args: unknown[]): void => {
    getWindow()?.webContents.send(channel, ...args)
  }

  // relay ssh manager events to renderer
  ssh.on('session:data', (sessionId: string, data: Buffer) => send(`ssh:data:${sessionId}`, data.toString('utf8')))
  ssh.on('session:status', (info) => send('ssh:status', info))
  ssh.on('hostkey:new', (info) => send('ssh:hostkey-new', info))
  ssh.on('hostkey:timeout', (info) => send('ssh:hostkey-timeout', info))
  ssh.on('hostkey:mismatch', (info) => send('ssh:hostkey-mismatch', info))
  ssh.on('forward:closed', (id) => send('forward:closed', id))
  ssh.on('forward:state', (ev) => send('forward:state', ev))
  ssh.on('client:error', () => {
    /* connection-level errors are surfaced per session/forward; listener exists so they are never fatal */
  })

  // Laptop sleep: timers freeze and TCP sockets silently die, but nothing
  // tells ssh2 — on wake the user would stare at a frozen terminal until the
  // keepalive window ran out. Kill stale sockets at resume so reconnection
  // starts immediately, and tell the renderer so it can reset retry budgets.
  let suspendedAt = 0
  powerMonitor.on('suspend', () => {
    suspendedAt = Date.now()
  })
  powerMonitor.on('resume', () => {
    const sleptMs = suspendedAt ? Date.now() - suspendedAt : 0
    suspendedAt = 0
    ssh.handleResume(sleptMs)
    send('power:resume', sleptMs)
  })

  // ---- hosts ----
  ipcMain.handle('hosts:list', () => store.listHosts())
  ipcMain.handle('hosts:save', (_e, host: Host) => {
    const exists = !!store.getHostRaw(host.id)
    store.saveHost(host)
    activity.audit(exists ? 'host.update' : 'host.create', host.label, `${host.username}@${host.hostname}:${host.port}`, 'ok')
  })
  ipcMain.handle('hosts:delete', (_e, id: string) => {
    const host = store.getHostRaw(id)
    store.deleteHost(id)
    activity.audit('host.delete', host?.label ?? id, undefined, 'ok')
  })
  ipcMain.handle('hosts:import-ssh-config', () => {
    const imported = importSSHConfig()
    const existing = new Set(store.listHosts().map((h) => `${h.hostname}:${h.port}:${h.username}`))
    let added = 0
    for (const host of imported) {
      if (!existing.has(`${host.hostname}:${host.port}:${host.username}`)) {
        store.saveHost(host)
        added++
      }
    }
    return added
  })

  // ---- keys ----
  ipcMain.handle('keys:list', () => store.listKeys())
  ipcMain.handle('keys:save', (_e, key: SSHKey) => {
    const exists = store.listKeys().some((item) => item.id === key.id)
    store.saveKey(key)
    activity.audit(exists ? 'key.update' : 'key.create', key.name, key.type, 'ok')
  })
  ipcMain.handle('keys:delete', (_e, id: string) => {
    const key = store.listKeys().find((item) => item.id === id)
    store.deleteKey(id)
    activity.audit('key.delete', key?.name ?? id, undefined, 'ok')
  })
  ipcMain.handle('keys:generate', (_e, type: 'ed25519' | 'rsa', name: string) => {
    const generated = generateSSHKey(type, `${name}@termite`)
    const key: SSHKey = {
      id: uuid(),
      name,
      type,
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      createdAt: Date.now()
    }
    store.saveKey(key)
    activity.audit('key.generate', key.name, key.type, 'ok')
    return { id: key.id, publicKey: key.publicKey }
  })
  ipcMain.handle('keys:import-file', async (_e, name: string) => {
    const win = getWindow()
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      title: 'Select private key file',
      defaultPath: homedir(),
      properties: ['openFile', 'showHiddenFiles']
    })
    if (result.canceled || !result.filePaths[0]) return null
    const privateKey = readFileSync(result.filePaths[0], 'utf8')
    const key: SSHKey = {
      id: uuid(),
      name: name || result.filePaths[0].split(/[\\/]/).pop() || 'imported',
      type: privateKey.includes('OPENSSH') ? 'ed25519' : 'rsa',
      publicKey: '',
      privateKey,
      createdAt: Date.now()
    }
    store.saveKey(key)
    activity.audit('key.import', key.name, key.type, 'ok')
    return { id: key.id }
  })

  // ---- snippets ----
  ipcMain.handle('snippets:list', () => store.listSnippets())
  ipcMain.handle('snippets:save', (_e, s: Snippet) => store.saveSnippet(s))
  ipcMain.handle('snippets:delete', (_e, id: string) => store.deleteSnippet(id))

  // ---- settings ----
  ipcMain.handle('settings:get', () => store.getSettings())
  ipcMain.handle('settings:save', (_e, s: AppSettings) => store.saveSettings(s))
  ipcMain.handle('activity:sessions', (_e, query?: string) => activity.list(query))
  ipcMain.handle('activity:session', (_e, id: string) => activity.read(id))
  ipcMain.handle('activity:audit', (_e, query?: string) => activity.listAudit(query))
  // only renderer-originated actions may be recorded; anything else could forge audit entries
  const RENDERER_AUDIT_ACTIONS = new Set([
    'ai.command.run', 'ai.script.run', 'ai.command.insert', 'ai.script.insert', 'ai.run.cancelled', 'snippet.run'
  ])
  ipcMain.handle('activity:record', (_e, event: { action: string; target?: string; detail?: string; outcome: 'ok' | 'error' | 'info' }) => {
    if (typeof event?.action !== 'string' || !RENDERER_AUDIT_ACTIONS.has(event.action)) return
    const outcome = event.outcome === 'ok' || event.outcome === 'error' ? event.outcome : 'info'
    activity.audit(event.action, event.target, event.detail, outcome)
  })

  // ---- ssh shell ----
  const TMUX_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
  ipcMain.handle('ssh:connect', async (_e, hostId: string, cols: number, rows: number, tmux?: string) => {
    if (tmux !== undefined) {
      // The command is assembled HERE from a strictly validated name — the
      // renderer never gets to run an arbitrary string in the PTY slot.
      if (typeof tmux !== 'string' || !TMUX_NAME_RE.test(tmux)) throw new Error('Invalid tmux session name')
      const host = store.getHostRaw(hostId)
      activity.audit('session.share', host?.label ?? hostId, `tmux session "${tmux}"`, 'ok')
      // Dedicated socket (-L termite) with a pinned TMUX_TMPDIR: shell setups
      // that wrap tmux (z4h and friends) point interactive shells at private
      // sockets, which would leave the probe, the attach and the join command
      // each talking to a different tmux server. Pinning both makes every
      // participant meet on the same server — and keeps the user's personal
      // tmux sessions out of the share listing.
      // The @termite marker lets the probe list only sessions this feature
      // created: shells that auto-spawn their own tmux sessions (z4h's
      // integrated mode) would otherwise litter the attach list with
      // lookalike sessions that aren't shared with anyone.
      const sessionId = await ssh.openShell(
        hostId, cols, rows,
        `env TMUX_TMPDIR=/tmp tmux -L termite new-session -A -s ${tmux}`
      )
      // Tag it once the session exists; a separate exec because a command
      // sequence after `new-session -A` does not reliably run while attached.
      ssh.exec(sessionId, `env TMUX_TMPDIR=/tmp tmux -L termite set-option -t ${tmux} @termite 1`).catch(() => undefined)
      return sessionId
    }
    return ssh.openShell(hostId, cols, rows)
  })
  // Probe tmux over the tab's existing connection: availability + shared sessions.
  ipcMain.handle('ssh:tmux-info', async (_e, sessionId: string): Promise<TmuxInfo> => {
    // ':' separator, never TAB: tmux ≥3.4 sanitizes control characters in
    // command output to '_', which silently corrupts tab-separated fields —
    // and ':' cannot appear in a session name tmux accepts.
    const probe =
      'command -v tmux >/dev/null 2>&1 && tmux -V && env TMUX_TMPDIR=/tmp tmux -L termite list-sessions -F "#{session_name}:#{session_attached}:#{@termite}" 2>/dev/null; exit 0'
    const { stdout } = await ssh.exec(sessionId, probe)
    const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean)
    if (!lines.length || !/^tmux /.test(lines[0])) return { available: false, sessions: [] }
    const sessions = lines.slice(1).flatMap((line) => {
      const [name, attached, marker] = line.split(':')
      if (!name || !TMUX_NAME_RE.test(name)) return [] // unshareable name — hide it
      if (marker !== '1') return [] // not created by Termite — not a shared session
      return [{ name, attachedClients: Number(attached) || 0 }]
    })
    return { available: true, version: lines[0].replace(/^tmux\s*/, ''), sessions }
  })
  ipcMain.on('ssh:write', (_e, sessionId: string, data: string) => ssh.write(sessionId, data))
  ipcMain.on('ssh:resize', (_e, sessionId: string, cols: number, rows: number) => ssh.resize(sessionId, cols, rows))
  ipcMain.handle('ssh:disconnect', (_e, sessionId: string) => ssh.closeShell(sessionId))
  ipcMain.handle('ssh:subscribe', (_e, sessionId: string) => ssh.subscribe(sessionId))
  ipcMain.handle('ssh:trust-hostkey', (_e, host: string, fingerprint: string) => {
    store.saveKnownHost({ host, fingerprint, addedAt: Date.now() })
    activity.audit('hostkey.trust', host, fingerprint, 'ok')
  })
  // first-contact decision: trust (pins + proceeds) or refuse (connection fails)
  ipcMain.handle('ssh:hostkey-answer', (_e, host: string, trust: boolean, fingerprint: string) => {
    ssh.answerHostKey(host, trust, fingerprint)
    activity.audit(trust ? 'hostkey.trust' : 'hostkey.reject', host, fingerprint, trust ? 'ok' : 'info')
  })
  ipcMain.handle('ssh:list-known-hosts', () => store.listKnownHosts())
  ipcMain.handle('ssh:remove-known-host', (_e, host: string) => {
    store.removeKnownHost(host)
    activity.audit('hostkey.forget', host, undefined, 'info')
  })

  // ---- sftp ----
  ipcMain.handle('sftp:open', (_e, hostId: string) => ssh.openSftp(hostId))
  ipcMain.handle('sftp:close', (_e, sftpId: string) => ssh.closeSftp(sftpId))
  ipcMain.handle('sftp:home', async (_e, sftpId: string) => {
    const { sftp } = await ssh.ensureSftp(sftpId)
    return sftpRealpath(sftp, '.')
  })
  ipcMain.handle('sftp:list', async (_e, sftpId: string, path: string) => {
    const { sftp } = await ssh.ensureSftp(sftpId)
    return sftpList(sftp, path)
  })
  ipcMain.handle('sftp:mkdir', async (_e, sftpId: string, path: string) => {
    const session = await ssh.ensureSftp(sftpId)
    await sftpMkdir(session.sftp, path)
    activity.audit('sftp.mkdir', store.getHostRaw(session.hostId)?.label, path, 'ok')
  })
  ipcMain.handle('sftp:rename', async (_e, sftpId: string, from: string, to: string) => {
    const session = await ssh.ensureSftp(sftpId)
    await sftpRename(session.sftp, from, to)
    activity.audit('sftp.rename', store.getHostRaw(session.hostId)?.label, `${from} → ${to}`, 'ok')
  })
  ipcMain.handle('sftp:chmod', async (_e, sftpId: string, path: string, mode: number) => {
    const session = await ssh.ensureSftp(sftpId)
    await sftpChmod(session.sftp, path, mode)
    activity.audit('sftp.chmod', store.getHostRaw(session.hostId)?.label, `${mode.toString(8)} ${path}`, 'ok')
  })
  ipcMain.handle('sftp:delete', async (_e, sftpId: string, path: string, isDirectory: boolean) => {
    const session = await ssh.ensureSftp(sftpId)
    await sftpDelete(session.sftp, path, isDirectory)
    activity.audit('sftp.delete', store.getHostRaw(session.hostId)?.label, path, 'ok')
  })
  // Counted so an update never offers to restart mid-transfer, which would
  // leave a half-written file at the far end.
  let transfersInFlight = 0
  const tracked = async <T,>(work: () => Promise<T>): Promise<T> => {
    transfersInFlight++
    try {
      return await work()
    } finally {
      transfersInFlight--
    }
  }

  ipcMain.handle('sftp:download', async (_e, sftpId: string, remotePath: string, localPath: string, isDirectory: boolean) => {
    const session = await ssh.ensureSftp(sftpId)
    const onProgress = (p: unknown): void => send('transfer:progress', p)
    await tracked(() =>
      isDirectory
        ? sftpDownloadDir(session.sftp, remotePath, localPath, onProgress)
        : sftpDownload(session.sftp, remotePath, localPath, onProgress)
    )
    activity.audit('sftp.download', store.getHostRaw(session.hostId)?.label, `${remotePath} → ${localPath}`, 'ok')
  })
  ipcMain.handle('sftp:upload', async (_e, sftpId: string, localPath: string, remotePath: string, isDirectory: boolean) => {
    const session = await ssh.ensureSftp(sftpId)
    const onProgress = (p: unknown): void => send('transfer:progress', p)
    await tracked(() =>
      isDirectory
        ? sftpUploadDir(session.sftp, localPath, remotePath, onProgress)
        : sftpUpload(session.sftp, localPath, remotePath, onProgress)
    )
    activity.audit('sftp.upload', store.getHostRaw(session.hostId)?.label, `${localPath} → ${remotePath}`, 'ok')
  })

  // ---- local fs (for the local pane) ----
  ipcMain.handle('fs:home', () => homedir())
  ipcMain.handle('fs:list', (_e, path: string) => localList(path))
  ipcMain.handle('fs:reveal', (_e, path: string) => shell.showItemInFolder(path))
  ipcMain.handle('fs:pick-save-dir', async () => {
    const win = getWindow()
    if (!win) return null
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : result.filePaths[0]
  })
  ipcMain.handle('fs:pick-files', async () => {
    const win = getWindow()
    if (!win) return []
    const result = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] })
    return result.canceled ? [] : result.filePaths
  })

  // ---- port forwards ----
  ipcMain.handle('forwards:list', () => ({
    saved: store.listForwards(),
    active: ssh.listActiveForwards()
  }))
  ipcMain.handle('forwards:save', (_e, f: PortForward) => store.saveForward(f))
  ipcMain.handle('forwards:delete', (_e, id: string) => {
    ssh.stopForward(id)
    store.deleteForward(id)
  })
  ipcMain.handle('forwards:start', async (_e, id: string) => {
    const f = store.listForwards().find((x) => x.id === id)
    if (!f) throw new Error('Forward not found')
    await ssh.startForward(f)
    activity.audit('forward.start', f.label, `${f.srcHost}:${f.srcPort} → ${f.dstHost}:${f.dstPort}`, 'ok')
  })
  ipcMain.handle('forwards:stop', (_e, id: string) => {
    const forward = store.listForwards().find((item) => item.id === id)
    ssh.stopForward(id)
    activity.audit('forward.stop', forward?.label ?? id, undefined, 'ok')
  })

  // ---- runbooks ----
  const runner = new RunbookRunner(store, ssh, (ev) => send('runbook:event', ev))
  ipcMain.handle('runbooks:list', () => store.listRunbooks())
  ipcMain.handle('runbooks:save', (_e, r: Runbook) => store.saveRunbook(r))
  ipcMain.handle('runbooks:delete', (_e, id: string) => store.deleteRunbook(id))
  ipcMain.handle('runbooks:run', async (_e, id: string, values?: Record<string, string>) => {
    const runbook = store.getRunbook(id)
    const safeValues: Record<string, string> = {}
    for (const [k, v] of Object.entries(values ?? {})) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) safeValues[k] = String(v)
    }
    const runId = await runner.start(id, safeValues)
    const vars = Object.keys(safeValues).length ? ` · ${Object.keys(safeValues).map((k) => `${k}=${safeValues[k]}`).join(', ').slice(0, 200)}` : ''
    activity.audit('runbook.start', runbook?.name ?? id, `${runbook?.steps.length ?? 0} steps${vars}`, 'ok')
    return runId
  })
  ipcMain.handle('runbooks:cancel', (_e, runId: string) => {
    runner.cancel(runId)
    activity.audit('runbook.cancel', runId, undefined, 'info')
  })

  // ---- command history (commands only, never output; see HistoryStore) ----
  const history = new HistoryStore()
  ipcMain.handle('history:list', () => history.list())
  ipcMain.handle('history:add', (_e, hostId: string, command: string) => {
    if (typeof hostId !== 'string' || typeof command !== 'string') return
    const host = store.getHostRaw(hostId)
    if (!host) return
    history.add(hostId, host.label, command)
  })
  ipcMain.handle('history:clear', () => {
    history.clear()
    activity.audit('history.clear', undefined, undefined, 'info')
  })

  // ---- session recordings (local only — captured, rendered and stored on this machine) ----
  ipcMain.handle('recordings:start', (_e, sessionId: string, cols: number, rows: number) => {
    const entry = recordings.start(sessionId, Math.max(2, Math.floor(cols) || 80), Math.max(2, Math.floor(rows) || 24))
    activity.audit('recording.start', entry.hostLabel, `recording ${entry.id}`, 'ok')
    return entry
  })
  ipcMain.handle('recordings:stop', (_e, recId: string) => {
    const entry = recordings.stop(recId)
    activity.audit('recording.stop', entry.hostLabel, `${entry.bytes.toLocaleString()} bytes captured`, 'ok')
    return entry
  })
  ipcMain.handle('recordings:list', () => recordings.list())
  ipcMain.handle('recordings:read-cast', (_e, recId: string) => recordings.readCast(recId))
  ipcMain.handle('recordings:save-video', (_e, recId: string, data: Uint8Array, ext: string) => {
    const entry = recordings.saveVideo(recId, data, ext)
    activity.audit('recording.render', entry.hostLabel, entry.videoFile, 'ok')
    return entry
  })
  ipcMain.handle('recordings:delete', (_e, recId: string) => {
    recordings.delete(recId)
    activity.audit('recording.delete', recId, undefined, 'info')
  })
  ipcMain.handle('recordings:reveal', (_e, recId: string) => recordings.reveal(recId))
  ipcMain.handle('recordings:play', (_e, recId: string) => recordings.play(recId))

  // ---- AI ----
  ipcMain.handle('ai:run', async (_e, req: AIRequest, sessionId?: string) => {
    if (sessionId && !req.terminalContext) {
      req.terminalContext = ssh.getRecentOutput(sessionId)
    }
    return runAI(store, req)
  })
  ipcMain.handle('ai:test', () => testAI(store))

  // ---- updates ----
  ipcMain.handle('updates:check', () => checkForUpdatesNow())

  return {
    getUpdateActivity: () => ({
      runbooks: runner.activeCount(),
      transfers: transfersInFlight,
      sessions: ssh.activeShellCount()
    }),
    flushHistory: () => history.flush()
  }
}
