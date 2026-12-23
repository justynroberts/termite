import { contextBridge, ipcRenderer } from 'electron'
import type {
  AIRequest, AIResponse, AppSettings, AuditEvent, FileEntry, ForwardStateEvent, HistoryEntry, Host, TmuxInfo,
  PortForward, KnownHost, RecordingEntry, Runbook, RunbookEvent, SessionLogSummary, SSHKey, SessionInfo, Snippet,
  TransferProgress, UpdateCheck
} from '../shared/types'

export interface TermiteAPI {
  hosts: {
    list(): Promise<Host[]>
    save(host: Host): Promise<void>
    delete(id: string): Promise<void>
    importSSHConfig(): Promise<number>
  }
  keys: {
    list(): Promise<SSHKey[]>
    save(key: SSHKey): Promise<void>
    delete(id: string): Promise<void>
    generate(type: 'ed25519' | 'rsa', name: string): Promise<{ id: string; publicKey: string }>
    importFile(name: string): Promise<{ id: string } | null>
  }
  snippets: {
    list(): Promise<Snippet[]>
    save(s: Snippet): Promise<void>
    delete(id: string): Promise<void>
  }
  settings: {
    get(): Promise<AppSettings>
    save(s: AppSettings): Promise<void>
  }
  activity: {
    sessions(query?: string): Promise<SessionLogSummary[]>
    session(id: string): Promise<string>
    audit(query?: string): Promise<AuditEvent[]>
    record(event: Pick<AuditEvent, 'action' | 'target' | 'detail' | 'outcome'>): Promise<void>
  }
  ssh: {
    connect(hostId: string, cols: number, rows: number, tmux?: string): Promise<string>
    tmuxInfo(sessionId: string): Promise<TmuxInfo>
    write(sessionId: string, data: string): void
    resize(sessionId: string, cols: number, rows: number): void
    disconnect(sessionId: string): Promise<void>
    subscribe(sessionId: string): Promise<string>
    trustHostKey(host: string, fingerprint: string): Promise<void>
    listKnownHosts(): Promise<KnownHost[]>
    removeKnownHost(host: string): Promise<void>
    onData(sessionId: string, cb: (data: string) => void): () => void
    onStatus(cb: (info: SessionInfo) => void): () => void
    onHostKeyMismatch(cb: (info: { host: string; fingerprint: string; known?: string }) => void): () => void
    onHostKeyNew(cb: (info: { host: string; fingerprint: string }) => void): () => void
    onHostKeyTimeout(cb: (info: { host: string }) => void): () => void
    answerHostKey(host: string, trust: boolean, fingerprint: string): Promise<void>
  }
  sftp: {
    open(hostId: string): Promise<string>
    close(sftpId: string): Promise<void>
    home(sftpId: string): Promise<string>
    list(sftpId: string, path: string): Promise<FileEntry[]>
    mkdir(sftpId: string, path: string): Promise<void>
    rename(sftpId: string, from: string, to: string): Promise<void>
    chmod(sftpId: string, path: string, mode: number): Promise<void>
    delete(sftpId: string, path: string, isDirectory: boolean): Promise<void>
    download(sftpId: string, remotePath: string, localPath: string, isDirectory: boolean): Promise<void>
    upload(sftpId: string, localPath: string, remotePath: string, isDirectory: boolean): Promise<void>
    onProgress(cb: (p: TransferProgress) => void): () => void
  }
  fs: {
    home(): Promise<string>
    list(path: string): Promise<FileEntry[]>
    reveal(path: string): Promise<void>
    pickSaveDir(): Promise<string | null>
    pickFiles(): Promise<string[]>
  }
  forwards: {
    list(): Promise<{ saved: PortForward[]; active: string[] }>
    save(f: PortForward): Promise<void>
    delete(id: string): Promise<void>
    start(id: string): Promise<void>
    stop(id: string): Promise<void>
    onClosed(cb: (id: string) => void): () => void
    onState(cb: (ev: ForwardStateEvent) => void): () => void
  }
  runbooks: {
    list(): Promise<Runbook[]>
    save(r: Runbook): Promise<void>
    delete(id: string): Promise<void>
    run(id: string, values?: Record<string, string>): Promise<string>
    cancel(runId: string): Promise<void>
    onEvent(cb: (ev: RunbookEvent) => void): () => void
  }
  history: {
    list(): Promise<HistoryEntry[]>
    add(hostId: string, command: string): Promise<void>
    clear(): Promise<void>
  }
  ai: {
    run(req: AIRequest, sessionId?: string): Promise<AIResponse>
    test(): Promise<AIResponse>
  }
  /** Terminal session recordings — captured, rendered and stored locally only. */
  recordings: {
    start(sessionId: string, cols: number, rows: number): Promise<RecordingEntry>
    stop(recId: string): Promise<RecordingEntry>
    list(): Promise<RecordingEntry[]>
    /** asciinema cast v2 text, replayed by the renderer to produce the video */
    readCast(recId: string): Promise<string>
    saveVideo(recId: string, data: Uint8Array, ext: 'mp4' | 'webm'): Promise<RecordingEntry>
    delete(recId: string): Promise<void>
    reveal(recId: string): Promise<void>
    play(recId: string): Promise<void>
  }
  windowFx: {
    capabilities(): Promise<{ material: boolean; platform: string }>
    setMaterial(effect: 'mica' | 'acrylic' | 'solid'): Promise<void>
    setOverlay(symbolColor: string): Promise<void>
    setFullscreen(on: boolean): Promise<void>
  }
  clipboard: {
    readText(): string
    writeText(text: string): void
  }
  power: {
    /** Fires after the machine wakes from sleep; sleptMs is how long it was out. */
    onResume(cb: (sleptMs: number) => void): () => void
  }
  updates: {
    /** Asks GitHub now. A newer build announces itself through a native dialog. */
    check(): Promise<UpdateCheck>
  }
  appInfo(): Promise<{ version: string; electron: string; node: string; platform: string }>
  openExternal(url: string): Promise<void>
  /** Renderer-side failures, so a blank window leaves a trace in the log. */
  reportError(report: {
    message: string
    stack: string
    componentStack: string
    source: string
  }): void
  platform: string
}

function sub(channel: string, cb: (...args: unknown[]) => void): () => void {
  const listener = (_e: unknown, ...args: unknown[]): void => cb(...args)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: TermiteAPI = {
  hosts: {
    list: () => ipcRenderer.invoke('hosts:list'),
    save: (host) => ipcRenderer.invoke('hosts:save', host),
    delete: (id) => ipcRenderer.invoke('hosts:delete', id),
    importSSHConfig: () => ipcRenderer.invoke('hosts:import-ssh-config')
  },
  keys: {
    list: () => ipcRenderer.invoke('keys:list'),
    save: (key) => ipcRenderer.invoke('keys:save', key),
    delete: (id) => ipcRenderer.invoke('keys:delete', id),
    generate: (type, name) => ipcRenderer.invoke('keys:generate', type, name),
    importFile: (name) => ipcRenderer.invoke('keys:import-file', name)
  },
  snippets: {
    list: () => ipcRenderer.invoke('snippets:list'),
    save: (s) => ipcRenderer.invoke('snippets:save', s),
    delete: (id) => ipcRenderer.invoke('snippets:delete', id)
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (s) => ipcRenderer.invoke('settings:save', s)
  },
  activity: {
    sessions: (query) => ipcRenderer.invoke('activity:sessions', query),
    session: (id) => ipcRenderer.invoke('activity:session', id),
    audit: (query) => ipcRenderer.invoke('activity:audit', query),
    record: (event) => ipcRenderer.invoke('activity:record', event)
  },
  ssh: {
    connect: (hostId, cols, rows, tmux) => ipcRenderer.invoke('ssh:connect', hostId, cols, rows, tmux),
    tmuxInfo: (sessionId) => ipcRenderer.invoke('ssh:tmux-info', sessionId),
    write: (sessionId, data) => ipcRenderer.send('ssh:write', sessionId, data),
    resize: (sessionId, cols, rows) => ipcRenderer.send('ssh:resize', sessionId, cols, rows),
    disconnect: (sessionId) => ipcRenderer.invoke('ssh:disconnect', sessionId),
    subscribe: (sessionId) => ipcRenderer.invoke('ssh:subscribe', sessionId),
    trustHostKey: (host, fingerprint) => ipcRenderer.invoke('ssh:trust-hostkey', host, fingerprint),
    listKnownHosts: () => ipcRenderer.invoke('ssh:list-known-hosts'),
    removeKnownHost: (host) => ipcRenderer.invoke('ssh:remove-known-host', host),
    onData: (sessionId, cb) => sub(`ssh:data:${sessionId}`, cb as (...args: unknown[]) => void),
    onStatus: (cb) => sub('ssh:status', cb as (...args: unknown[]) => void),
    onHostKeyMismatch: (cb) => sub('ssh:hostkey-mismatch', cb as (...args: unknown[]) => void),
    onHostKeyNew: (cb) => sub('ssh:hostkey-new', cb as (...args: unknown[]) => void),
    onHostKeyTimeout: (cb) => sub('ssh:hostkey-timeout', cb as (...args: unknown[]) => void),
    answerHostKey: (host, trust, fingerprint) => ipcRenderer.invoke('ssh:hostkey-answer', host, trust, fingerprint)
  },
  sftp: {
    open: (hostId) => ipcRenderer.invoke('sftp:open', hostId),
    close: (sftpId) => ipcRenderer.invoke('sftp:close', sftpId),
    home: (sftpId) => ipcRenderer.invoke('sftp:home', sftpId),
    list: (sftpId, path) => ipcRenderer.invoke('sftp:list', sftpId, path),
    mkdir: (sftpId, path) => ipcRenderer.invoke('sftp:mkdir', sftpId, path),
    rename: (sftpId, from, to) => ipcRenderer.invoke('sftp:rename', sftpId, from, to),
    chmod: (sftpId, path, mode) => ipcRenderer.invoke('sftp:chmod', sftpId, path, mode),
    delete: (sftpId, path, isDirectory) => ipcRenderer.invoke('sftp:delete', sftpId, path, isDirectory),
    download: (sftpId, remotePath, localPath, isDirectory) =>
      ipcRenderer.invoke('sftp:download', sftpId, remotePath, localPath, isDirectory),
    upload: (sftpId, localPath, remotePath, isDirectory) =>
      ipcRenderer.invoke('sftp:upload', sftpId, localPath, remotePath, isDirectory),
    onProgress: (cb) => sub('transfer:progress', cb as (...args: unknown[]) => void)
  },
  fs: {
    home: () => ipcRenderer.invoke('fs:home'),
    list: (path) => ipcRenderer.invoke('fs:list', path),
    reveal: (path) => ipcRenderer.invoke('fs:reveal', path),
    pickSaveDir: () => ipcRenderer.invoke('fs:pick-save-dir'),
    pickFiles: () => ipcRenderer.invoke('fs:pick-files')
  },
  forwards: {
    list: () => ipcRenderer.invoke('forwards:list'),
    save: (f) => ipcRenderer.invoke('forwards:save', f),
    delete: (id) => ipcRenderer.invoke('forwards:delete', id),
    start: (id) => ipcRenderer.invoke('forwards:start', id),
    stop: (id) => ipcRenderer.invoke('forwards:stop', id),
    onClosed: (cb) => sub('forward:closed', cb as (...args: unknown[]) => void),
    onState: (cb) => sub('forward:state', cb as (...args: unknown[]) => void)
  },
  runbooks: {
    list: () => ipcRenderer.invoke('runbooks:list'),
    save: (r) => ipcRenderer.invoke('runbooks:save', r),
    delete: (id) => ipcRenderer.invoke('runbooks:delete', id),
    run: (id, values) => ipcRenderer.invoke('runbooks:run', id, values),
    cancel: (runId) => ipcRenderer.invoke('runbooks:cancel', runId),
    onEvent: (cb) => sub('runbook:event', cb as (...args: unknown[]) => void)
  },
  history: {
    list: () => ipcRenderer.invoke('history:list'),
    add: (hostId, command) => ipcRenderer.invoke('history:add', hostId, command),
    clear: () => ipcRenderer.invoke('history:clear')
  },
  ai: {
    run: (req, sessionId) => ipcRenderer.invoke('ai:run', req, sessionId),
    test: () => ipcRenderer.invoke('ai:test')
  },
  recordings: {
    start: (sessionId, cols, rows) => ipcRenderer.invoke('recordings:start', sessionId, cols, rows),
    stop: (recId) => ipcRenderer.invoke('recordings:stop', recId),
    list: () => ipcRenderer.invoke('recordings:list'),
    readCast: (recId) => ipcRenderer.invoke('recordings:read-cast', recId),
    saveVideo: (recId, data, ext) => ipcRenderer.invoke('recordings:save-video', recId, data, ext),
    delete: (recId) => ipcRenderer.invoke('recordings:delete', recId),
    reveal: (recId) => ipcRenderer.invoke('recordings:reveal', recId),
    play: (recId) => ipcRenderer.invoke('recordings:play', recId)
  },
  windowFx: {
    capabilities: () => ipcRenderer.invoke('window:capabilities'),
    setMaterial: (effect) => ipcRenderer.invoke('window:set-material', effect),
    setOverlay: (symbolColor) => ipcRenderer.invoke('window:set-overlay', symbolColor),
    setFullscreen: (on) => ipcRenderer.invoke('window:set-fullscreen', on)
  },
  clipboard: {
    readText: () => ipcRenderer.sendSync('clipboard:read'),
    writeText: (text) => ipcRenderer.send('clipboard:write', text)
  },
  power: {
    onResume: (cb) => sub('power:resume', cb as (...args: unknown[]) => void)
  },
  updates: {
    check: () => ipcRenderer.invoke('updates:check')
  },
  appInfo: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  reportError: (report) => ipcRenderer.send('app:report-error', report),
  platform: process.platform
}

contextBridge.exposeInMainWorld('termite', api)
