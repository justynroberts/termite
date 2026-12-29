import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type JSX, type ReactNode
} from 'react'
import type {
  AIRequest, AppSettings, Host, PortForward, Runbook, RunbookEvent, SSHKey, SessionInfo, Snippet,
  TransferProgress
} from '../../shared/types'
import { DEFAULT_SETTINGS, LOCAL_HOST_ID, localHost } from '../../shared/types'

export type View = 'hosts' | 'keys' | 'snippets' | 'forwards' | 'runbooks' | 'audit' | 'settings'

/** Something on screen the AI can be asked about, other than a terminal. */
export interface AiSubject {
  /** Shown on the drawer's chip, e.g. "session · web-01". */
  label: string
  /** Built lazily: a transcript can be large and is only needed if asked for. */
  context: () => string
  kind: AIRequest['kind']
  /** Quick actions offered for this subject. */
  actions: Array<{ label: string; prompt: string }>
}

/** A question handed to the AI drawer from elsewhere in the app. */
export interface AiSeed {
  kind: AIRequest['kind']
  prompt: string
  /** Pre-built context; when set, the main process does not substitute its own. */
  context: string
  /** What the conversation is about, shown in the transcript and sent as hostLabel. */
  label: string
}

// ---- runbook run tracking ----
export interface RunHostState {
  hostId: string
  status: 'pending' | 'running' | 'ok' | 'failed'
  exitCode?: number
  error?: string
  output: string
}
export interface RunStepState {
  stepId: string
  name: string
  status: 'pending' | 'running' | 'ok' | 'failed' | 'skipped'
  hosts: RunHostState[]
  /** why the step failed before reaching any host (e.g. no hosts matched its tags) */
  error?: string
}
export interface RunState {
  runId: string
  runbookName: string
  status: 'running' | 'ok' | 'failed' | 'cancelled'
  steps: RunStepState[]
  startedAt: number
  /** variable values this run was started with, for display */
  values?: Record<string, string>
}

const MAX_HOST_OUTPUT = 200_000

export interface TermPane {
  paneId: string
  sessionId?: string
  status: SessionInfo['status']
}

export interface Tab {
  id: string
  kind: 'terminal' | 'sftp' | 'runbook'
  hostId: string
  title: string
  sftpId?: string
  /** sftp connection status; terminal tabs aggregate their panes */
  status: SessionInfo['status']
  /** terminal tabs: columns of stacked panes */
  columns?: TermPane[][]
  /** terminal tabs: attach to this tmux session on the host (shared sessions) */
  tmuxSession?: string
  /** runbook tabs */
  runId?: string
}

export interface Toast {
  id: number
  kind: 'info' | 'error' | 'warn'
  text: string
}

export function tabStatus(tab: Tab): SessionInfo['status'] {
  if (tab.kind === 'runbook') return tab.status
  if (tab.kind !== 'terminal' || !tab.columns) return tab.status
  const panes = tab.columns.flat()
  if (panes.some((p) => p.status === 'connected')) return 'connected'
  if (panes.some((p) => p.status === 'connecting')) return 'connecting'
  if (panes.some((p) => p.status === 'error')) return 'error'
  return 'disconnected'
}

interface AppState {
  view: View
  setView(v: View): void
  hosts: Host[]
  keys: SSHKey[]
  snippets: Snippet[]
  forwards: PortForward[]
  runbooks: Runbook[]
  runs: Record<string, RunState>
  /** A question queued for the AI drawer, consumed once when it opens. */
  aiSeed: AiSeed | null
  /**
   * What the AI would be talking about on the current screen, when that is not
   * a terminal. Published by whichever view owns the selection — the audit page
   * knows which transcript is open, and nothing else can.
   */
  aiSubject: AiSubject | null
  setAiSubject(subject: AiSubject | null): void
  askAI(seed: AiSeed): void
  clearAiSeed(): void
  refreshRunbooks(): Promise<void>
  runRunbook(rb: Runbook, values?: Record<string, string>): Promise<void>
  cancelRun(runId: string): void
  activeForwards: string[]
  settings: AppSettings
  tabs: Tab[]
  activeTabId: string | null
  setActiveTabId(id: string): void
  aiOpen: boolean
  setAiOpen(open: boolean | ((v: boolean) => boolean)): void
  transfers: TransferProgress[]
  toasts: Toast[]
  toast(text: string, kind?: Toast['kind']): void
  refreshHosts(): Promise<void>
  refreshKeys(): Promise<void>
  refreshSnippets(): Promise<void>
  refreshForwards(): Promise<void>
  saveSettings(s: AppSettings): Promise<void>
  openTerminal(host: Host, tmuxSession?: string): void
  /** A shell on this machine, in a new tab. */
  openLocalTerminal(): void
  /** A saved host, or the local machine for LOCAL_HOST_ID. */
  hostById(id: string): Host | undefined
  duplicateTerminal(tabId: string): void
  broadcastTabs: Set<string>
  toggleBroadcast(tabId: string): void
  broadcastTerminalInput(tabId: string, sourcePaneId: string, data: string): void
  openSftp(host: Host): void
  closeTab(id: string): void
  updateTab(id: string, patch: Partial<Tab>): void
  /** pane management */
  updatePane(tabId: string, paneId: string, patch: Partial<TermPane>): void
  splitPane(tabId: string, direction: 'right' | 'down'): void
  closePane(tabId: string, paneId: string): void
  activePaneId: Record<string, string>
  setActivePane(tabId: string, paneId: string): void
  /** session id of the focused pane in the active terminal tab */
  activeSessionId: string | undefined
  /** write into the focused terminal (used by snippets & AI) */
  sendToActiveTerminal(text: string): void
  activeTab: Tab | null
  /** pending first-contact host key decision (connection is waiting) */
  hostKeyPrompt: { host: string; fingerprint: string } | null
  answerHostKey(trust: boolean): void
}

const Ctx = createContext<AppState | null>(null)

let toastSeq = 0
let tabSeq = 0
let paneSeq = 0

const MAX_PANES = 8
const MAX_COLS = 4
const MAX_ROWS = 4
const WORKSPACE_KEY = 'termite.workspace.v1'

interface SavedWorkspaceTab {
  hostId: string
  title: string
  columns: number[]
  tmux?: string
}

function newPane(): TermPane {
  return { paneId: `pane-${++paneSeq}`, status: 'connecting' }
}

export function AppStateProvider({ children }: { children: ReactNode }): JSX.Element {
  const [view, setView] = useState<View>('hosts')
  const [hosts, setHosts] = useState<Host[]>([])
  // Distinguishes "no hosts saved" from "not loaded yet": a workspace of only
  // local tabs has to restore on a machine with an empty host list.
  const [hostsLoaded, setHostsLoaded] = useState(false)
  const [keys, setKeys] = useState<SSHKey[]>([])
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [forwards, setForwards] = useState<PortForward[]>([])
  const [runbooks, setRunbooks] = useState<Runbook[]>([])
  const [runs, setRuns] = useState<Record<string, RunState>>({})
  const [aiSeed, setAiSeed] = useState<AiSeed | null>(null)
  const [aiSubject, setAiSubject] = useState<AiSubject | null>(null)
  const runsRef = useRef<Record<string, RunState>>({})
  runsRef.current = runs
  const [activeForwards, setActiveForwards] = useState<string[]>([])
  const [settings, setSettings] = useState<AppSettings>({ ...DEFAULT_SETTINGS })
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [activePaneId, setActivePaneId] = useState<Record<string, string>>({})
  const [aiOpen, setAiOpen] = useState(false)
  const [transfers, setTransfers] = useState<TransferProgress[]>([])
  const [toasts, setToasts] = useState<Toast[]>([])
  const [broadcastTabs, setBroadcastTabs] = useState<Set<string>>(new Set())
  const [hostKeyPrompt, setHostKeyPrompt] = useState<{ host: string; fingerprint: string } | null>(null)
  const broadcastTabsRef = useRef<Set<string>>(new Set())
  broadcastTabsRef.current = broadcastTabs
  const tabsRef = useRef<Tab[]>([])
  const workspaceRestoredRef = useRef(false)
  tabsRef.current = tabs
  const activeTabIdRef = useRef<string | null>(null)
  activeTabIdRef.current = activeTabId
  const activePaneIdRef = useRef<Record<string, string>>({})
  activePaneIdRef.current = activePaneId

  const toast = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = ++toastSeq
    setToasts((t) => [...t, { id, kind, text }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 8000 : 4000)
  }, [])

  const refreshHosts = useCallback(async () => {
    setHosts(await window.termite.hosts.list())
    setHostsLoaded(true)
  }, [])
  const localMachine = useMemo(() => localHost(window.termite.platform), [])
  const hostById = useCallback(
    (id: string): Host | undefined => (id === LOCAL_HOST_ID ? localMachine : hosts.find((h) => h.id === id)),
    [hosts, localMachine]
  )
  const refreshKeys = useCallback(async () => setKeys(await window.termite.keys.list()), [])
  const refreshSnippets = useCallback(async () => setSnippets(await window.termite.snippets.list()), [])
  const refreshForwards = useCallback(async () => {
    const { saved, active } = await window.termite.forwards.list()
    setForwards(saved)
    setActiveForwards(active)
  }, [])
  const refreshRunbooks = useCallback(async () => setRunbooks(await window.termite.runbooks.list()), [])

  useEffect(() => {
    refreshHosts()
    refreshKeys()
    refreshSnippets()
    refreshForwards()
    refreshRunbooks()
    window.termite.settings.get().then(setSettings)
  }, [refreshHosts, refreshKeys, refreshSnippets, refreshForwards, refreshRunbooks])

  // Restore terminal topology only (never session IDs or terminal contents).
  // Each restored pane establishes a fresh SSH connection using the saved host.
  useEffect(() => {
    if (workspaceRestoredRef.current || !hostsLoaded) return
    workspaceRestoredRef.current = true
    try {
      const saved = JSON.parse(localStorage.getItem(WORKSPACE_KEY) ?? '[]') as SavedWorkspaceTab[]
      const restored: Tab[] = []
      const active: Record<string, string> = {}
      for (const item of saved.slice(0, 12)) {
        const host = hostById(item.hostId)
        if (!host) continue
        const id = `tab-${++tabSeq}`
        const columns = (item.columns.length ? item.columns : [1]).slice(0, MAX_COLS).map((count) =>
          Array.from({ length: Math.max(1, Math.min(MAX_ROWS, count)) }, () => newPane())
        )
        const tmuxSession = typeof item.tmux === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(item.tmux) ? item.tmux : undefined
        restored.push({ id, kind: 'terminal', hostId: host.id, title: item.title || host.label, status: 'connecting', columns, tmuxSession })
        active[id] = columns[0][0].paneId
      }
      if (restored.length) {
        setTabs(restored)
        setActivePaneId(active)
        setActiveTabId(restored[0].id)
        toast(`Restored ${restored.length} terminal workspace${restored.length === 1 ? '' : 's'}`)
      }
    } catch {
      localStorage.removeItem(WORKSPACE_KEY)
    }
  }, [hostsLoaded, hostById, toast])

  useEffect(() => {
    if (!workspaceRestoredRef.current) return
    const saved: SavedWorkspaceTab[] = tabs
      .filter((tab) => tab.kind === 'terminal' && tab.columns)
      .map((tab) => ({ hostId: tab.hostId, title: tab.title, columns: tab.columns!.map((column) => column.length), tmux: tab.tmuxSession }))
    localStorage.setItem(WORKSPACE_KEY, JSON.stringify(saved))
  }, [tabs])

  // runbook execution events → run state + tab status.
  // Events can arrive before the run() invoke resolves and registers the run —
  // buffer those and replay them once the run exists instead of dropping them.
  const pendingRunEventsRef = useRef<Map<string, RunbookEvent[]>>(new Map())
  const applyRunEventRef = useRef<(ev: RunbookEvent) => void>(() => undefined)
  useEffect(() => {
    const apply = (ev: RunbookEvent): void => {
      setRuns((prev) => {
        const run = prev[ev.runId]
        if (!run) {
          const buffer = pendingRunEventsRef.current.get(ev.runId) ?? []
          buffer.push(ev)
          pendingRunEventsRef.current.set(ev.runId, buffer)
          return prev
        }
        // structural sharing: clone only the step/host the event touches —
        // deep-cloning every host's accumulated output per chunk froze the UI
        const next: RunState = { ...run, steps: [...run.steps] }
        const stepIdx = next.steps.findIndex((s) => s.stepId === ev.stepId)
        let step = stepIdx >= 0 ? next.steps[stepIdx] : undefined
        if (step) {
          step = { ...step, hosts: [...step.hosts] }
          next.steps[stepIdx] = step
        }
        const hostIdx = step ? step.hosts.findIndex((h) => h.hostId === ev.hostId) : -1
        let host = step && hostIdx >= 0 ? step.hosts[hostIdx] : undefined
        if (step && host) {
          host = { ...host }
          step.hosts[hostIdx] = host
        }
        switch (ev.kind) {
          case 'step-start':
            if (step) {
              step.status = 'running'
              // Tag targets are resolved by the runner, so the hosts a step
              // actually reaches are only known now. Replace the placeholder
              // list rather than trusting what the runbook was saved with,
              // keeping any host already carrying output.
              if (ev.hostIds) {
                step.hosts = ev.hostIds.map(
                  (hostId) =>
                    step.hosts.find((h) => h.hostId === hostId) ?? {
                      hostId,
                      status: 'pending' as const,
                      output: ''
                    }
                )
              }
            }
            break
          case 'host-start':
            if (host) host.status = 'running'
            break
          case 'data':
            if (host) {
              host.output = (host.output + (ev.data ?? '')).slice(-MAX_HOST_OUTPUT)
            }
            break
          case 'host-done':
            if (host) {
              host.status = ev.ok ? 'ok' : 'failed'
              host.exitCode = ev.exitCode
              host.error = ev.error
            }
            break
          case 'step-done':
            if (step) {
              step.status = ev.ok ? 'ok' : 'failed'
              if (ev.error) step.error = ev.error
            }
            break
          case 'run-done':
            next.status = ev.cancelled ? 'cancelled' : ev.ok ? 'ok' : 'failed'
            for (const s of next.steps) if (s.status === 'pending') s.status = 'skipped'
            setTabs((t) =>
              t.map((tab) =>
                tab.runId === ev.runId
                  ? { ...tab, status: ev.ok && !ev.cancelled ? 'connected' : 'error' }
                  : tab
              )
            )
            break
        }
        return { ...prev, [ev.runId]: next }
      })
    }
    applyRunEventRef.current = apply
    return window.termite.runbooks.onEvent(apply)
  }, [])

  // session status updates → panes
  const closePaneRef = useRef<(tabId: string, paneId: string) => void>(() => undefined)
  useEffect(() => {
    return window.termite.ssh.onStatus((info) => {
      setTabs((t) =>
        t.map((tab) => {
          if (tab.kind !== 'terminal' || !tab.columns) return tab
          let changed = false
          const columns = tab.columns.map((col) =>
            col.map((p) => {
              if (p.sessionId === info.sessionId && p.status !== info.status) {
                changed = true
                return { ...p, status: info.status }
              }
              return p
            })
          )
          return changed ? { ...tab, columns } : tab
        })
      )
      // shell exited (user typed `exit`): collapse the pane if the tab is split,
      // so dead panes never linger. A lone pane keeps its scrollback visible.
      // Only CLEAN exits collapse — a dropped link leaves the pane in place so
      // TerminalPane can auto-reconnect into it.
      if (info.status === 'disconnected' && info.clean) {
        const tab = tabsRef.current.find(
          (x) => x.kind === 'terminal' && x.columns?.flat().some((p) => p.sessionId === info.sessionId)
        )
        const pane = tab?.columns?.flat().find((p) => p.sessionId === info.sessionId)
        if (tab && pane && (tab.columns?.flat().length ?? 0) > 1) {
          closePaneRef.current(tab.id, pane.paneId)
        }
      }
      // toast only errors on sessions a pane owns — reconnect attempts report
      // into their terminal instead of stacking toasts
      if (info.status === 'error' && info.error) {
        const owned = tabsRef.current.some(
          (x) => x.kind === 'terminal' && x.columns?.flat().some((p) => p.sessionId === info.sessionId)
        )
        if (owned) toast(`${info.hostLabel}: ${info.error}`, 'error')
      }
    })
  }, [toast])

  // host key mismatch warnings
  useEffect(() => {
    return window.termite.ssh.onHostKeyMismatch((info) => {
      toast(
        `HOST KEY CHANGED for ${info.host}! Possible MITM attack. Connection refused. ` +
          `New fingerprint: ${info.fingerprint}. If this is expected, remove the host from known hosts in Settings.`,
        'error'
      )
    })
  }, [toast])

  // first-contact host key verification: the connection waits on this answer
  useEffect(() => {
    return window.termite.ssh.onHostKeyNew((info) => setHostKeyPrompt(info))
  }, [])
  useEffect(() => {
    return window.termite.ssh.onHostKeyTimeout((info) => {
      setHostKeyPrompt((p) => (p?.host === info.host ? null : p))
      toast(`Connection to ${info.host} refused — host key was not confirmed in time`, 'warn')
    })
  }, [toast])
  const answerHostKey = useCallback(
    (trust: boolean) => {
      if (!hostKeyPrompt) return
      void window.termite.ssh.answerHostKey(hostKeyPrompt.host, trust, hostKeyPrompt.fingerprint)
      setHostKeyPrompt(null)
    },
    [hostKeyPrompt]
  )

  // transfer progress
  useEffect(() => {
    return window.termite.sftp.onProgress((p) => {
      setTransfers((prev) => {
        const idx = prev.findIndex((x) => x.transferId === p.transferId)
        return idx >= 0 ? [...prev.slice(0, idx), p, ...prev.slice(idx + 1)] : [...prev, p]
      })
      if (p.done) {
        if (p.error) toast(`Transfer of ${p.filename} failed: ${p.error}`, 'error')
        setTimeout(
          () => setTransfers((prev) => prev.filter((x) => x.transferId !== p.transferId)),
          p.error ? 5000 : 2500
        )
      }
    })
  }, [toast])

  useEffect(() => {
    return window.termite.forwards.onClosed(() => refreshForwards())
  }, [refreshForwards])

  // tunnel resilience: tell the user when a forward drops, heals, or gives up
  useEffect(() => {
    return window.termite.forwards.onState((ev) => {
      const label = forwards.find((f) => f.id === ev.id)?.label ?? 'Tunnel'
      if (ev.state === 'reconnecting' && ev.attempt === 1) toast(`${label}: connection lost — reconnecting…`, 'warn')
      else if (ev.state === 'restored') toast(`${label}: tunnel restored`)
      else if (ev.state === 'closed') toast(`${label}: tunnel closed after repeated failures`, 'error')
      if (ev.state !== 'reconnecting') refreshForwards()
    })
  }, [forwards, toast, refreshForwards])

  const saveSettings = useCallback(async (s: AppSettings) => {
    await window.termite.settings.save(s)
    setSettings(await window.termite.settings.get())
  }, [])

  const openTerminal = useCallback((host: Host, tmuxSession?: string) => {
    const id = `tab-${++tabSeq}`
    const pane = newPane()
    setTabs((t) => [
      ...t,
      {
        id,
        kind: 'terminal',
        hostId: host.id,
        title: tmuxSession ? `${host.label} ⧉ ${tmuxSession}` : host.label,
        status: 'connecting',
        columns: [[pane]],
        tmuxSession
      }
    ])
    setActivePaneId((m) => ({ ...m, [id]: pane.paneId }))
    setActiveTabId(id)
  }, [])

  const openLocalTerminal = useCallback(() => openTerminal(localMachine), [openTerminal, localMachine])

  const duplicateTerminal = useCallback((tabId: string) => {
    const source = tabsRef.current.find((t) => t.id === tabId)
    if (!source || source.kind !== 'terminal') return
    const host = hostById(source.hostId)
    if (!host) {
      toast('The host for this session no longer exists', 'error')
      return
    }
    const id = `tab-${++tabSeq}`
    const pane = newPane()
    setTabs((current) => [
      ...current,
      {
        id,
        kind: 'terminal',
        hostId: host.id,
        title: `${source.title} copy`,
        status: 'connecting',
        columns: [[pane]],
        tmuxSession: source.tmuxSession
      }
    ])
    setActivePaneId((current) => ({ ...current, [id]: pane.paneId }))
    setActiveTabId(id)
    toast(`Duplicated ${source.title}`)
  }, [hostById, toast])

  const toggleBroadcast = useCallback((tabId: string) => {
    setBroadcastTabs((current) => {
      const next = new Set(current)
      if (next.has(tabId)) {
        next.delete(tabId)
        toast('Synchronized input off')
      } else {
        const tab = tabsRef.current.find((candidate) => candidate.id === tabId)
        if (!tab || (tab.columns?.flat().length ?? 0) < 2) {
          toast('Split the terminal before enabling synchronized input', 'warn')
          return current
        }
        next.add(tabId)
        toast('Synchronized input on — typing goes to every pane', 'warn')
      }
      return next
    })
  }, [toast])

  const broadcastTerminalInput = useCallback((tabId: string, sourcePaneId: string, data: string) => {
    if (!broadcastTabsRef.current.has(tabId)) return
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId)
    for (const pane of tab?.columns?.flat() ?? []) {
      if (pane.paneId !== sourcePaneId && pane.sessionId && pane.status === 'connected') {
        window.termite.ssh.write(pane.sessionId, data)
      }
    }
  }, [])

  const runRunbook = useCallback(async (rb: Runbook, values?: Record<string, string>) => {
    let runId: string
    try {
      runId = await window.termite.runbooks.run(rb.id, values)
    } catch (err) {
      toast(`Could not start ${rb.name}: ${err instanceof Error ? err.message : err}`, 'error')
      return
    }
    const runState: RunState = {
      runId,
      runbookName: rb.name,
      status: 'running',
      startedAt: Date.now(),
      values,
      steps: rb.steps.map((s) => ({
        stepId: s.id,
        name: s.name,
        status: 'pending',
        hosts: s.hostIds.map((hostId) => ({ hostId, status: 'pending', output: '' }))
      }))
    }
    setRuns((prev) => ({ ...prev, [runId]: runState }))
    // replay any events that raced ahead of the run() invoke's response
    const buffered = pendingRunEventsRef.current.get(runId)
    pendingRunEventsRef.current.delete(runId)
    if (buffered) for (const ev of buffered) applyRunEventRef.current(ev)
    const id = `tab-${++tabSeq}`
    setTabs((t) => [
      ...t,
      { id, kind: 'runbook', hostId: '', title: `▶ ${rb.name}`, status: 'connecting', runId }
    ])
    setActiveTabId(id)
  }, [toast])

  const cancelRun = useCallback((runId: string) => {
    window.termite.runbooks.cancel(runId)
  }, [])

  const openSftp = useCallback((host: Host) => {
    const id = `tab-${++tabSeq}`
    setTabs((t) => [...t, { id, kind: 'sftp', hostId: host.id, title: `${host.label} — files`, status: 'connecting' }])
    setActiveTabId(id)
  }, [])

  const closeTab = useCallback((id: string) => {
    const tab = tabsRef.current.find((t) => t.id === id)
    if (tab?.columns) {
      for (const p of tab.columns.flat()) {
        if (p.sessionId) window.termite.ssh.disconnect(p.sessionId)
      }
    }
    if (tab?.sftpId) window.termite.sftp.close(tab.sftpId)
    if (tab?.runId) {
      // a still-running run keeps executing on the servers — cancel it, and
      // free its buffered output either way (it was held for the app lifetime)
      const runId = tab.runId
      if (runsRef.current[runId]?.status === 'running') window.termite.runbooks.cancel(runId)
      setRuns((prev) => {
        if (!(runId in prev)) return prev
        const next = { ...prev }
        delete next[runId]
        return next
      })
    }
    setActivePaneId((m) => {
      const next = { ...m }
      delete next[id]
      return next
    })
    setTabs((t) => {
      const next = t.filter((x) => x.id !== id)
      setActiveTabId((current) => {
        if (current !== id) return current
        return next.length ? next[next.length - 1].id : null
      })
      return next
    })
    setBroadcastTabs((current) => {
      if (!current.has(id)) return current
      const next = new Set(current)
      next.delete(id)
      return next
    })
  }, [])

  const updateTab = useCallback((id: string, patch: Partial<Tab>) => {
    setTabs((t) => t.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)))
  }, [])

  const updatePane = useCallback((tabId: string, paneId: string, patch: Partial<TermPane>) => {
    setTabs((t) =>
      t.map((tab) => {
        if (tab.id !== tabId || !tab.columns) return tab
        return {
          ...tab,
          columns: tab.columns.map((col) => col.map((p) => (p.paneId === paneId ? { ...p, ...patch } : p)))
        }
      })
    )
  }, [])

  const setActivePane = useCallback((tabId: string, paneId: string) => {
    setActivePaneId((m) => (m[tabId] === paneId ? m : { ...m, [tabId]: paneId }))
  }, [])

  const splitPane = useCallback(
    (tabId: string, direction: 'right' | 'down') => {
      const tab = tabsRef.current.find((t) => t.id === tabId)
      if (!tab || tab.kind !== 'terminal' || !tab.columns) return
      const total = tab.columns.flat().length
      if (total >= MAX_PANES) {
        toast(`Maximum of ${MAX_PANES} panes per tab`, 'warn')
        return
      }
      const currentPaneId = activePaneIdRef.current[tabId] ?? tab.columns[0][0]?.paneId
      let colIdx = tab.columns.findIndex((col) => col.some((p) => p.paneId === currentPaneId))
      if (colIdx < 0) colIdx = 0
      const pane = newPane()

      if (direction === 'right') {
        if (tab.columns.length >= MAX_COLS) {
          toast(`Maximum of ${MAX_COLS} columns`, 'warn')
          return
        }
        const columns = [...tab.columns]
        columns.splice(colIdx + 1, 0, [pane])
        updateTab(tabId, { columns })
      } else {
        if (tab.columns[colIdx].length >= MAX_ROWS) {
          toast(`Maximum of ${MAX_ROWS} rows per column`, 'warn')
          return
        }
        const rowIdx = tab.columns[colIdx].findIndex((p) => p.paneId === currentPaneId)
        const columns = tab.columns.map((col, i) => {
          if (i !== colIdx) return col
          const next = [...col]
          next.splice(rowIdx + 1, 0, pane)
          return next
        })
        updateTab(tabId, { columns })
      }
      setActivePane(tabId, pane.paneId)
    },
    [toast, updateTab, setActivePane]
  )

  const closePane = useCallback(
    (tabId: string, paneId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId)
      if (!tab || !tab.columns) return
      const pane = tab.columns.flat().find((p) => p.paneId === paneId)
      if (tab.columns.flat().length <= 1) {
        closeTab(tabId)
        return
      }
      if (pane?.sessionId) window.termite.ssh.disconnect(pane.sessionId)
      const columns = tab.columns.map((col) => col.filter((p) => p.paneId !== paneId)).filter((col) => col.length > 0)
      updateTab(tabId, { columns })
      if (columns.flat().length < 2 && broadcastTabsRef.current.has(tabId)) {
        setBroadcastTabs((current) => {
          const next = new Set(current)
          next.delete(tabId)
          return next
        })
        toast('Synchronized input off')
      }
      if (activePaneIdRef.current[tabId] === paneId) {
        const first = columns[0]?.[0]
        if (first) setActivePane(tabId, first.paneId)
      }
    },
    [closeTab, updateTab, setActivePane, toast]
  )

  closePaneRef.current = closePane

  const activeTab = useMemo(() => tabs.find((t) => t.id === activeTabId) ?? null, [tabs, activeTabId])

  const activeSessionId = useMemo(() => {
    if (!activeTab || activeTab.kind !== 'terminal' || !activeTab.columns) return undefined
    const paneId = activePaneId[activeTab.id]
    const pane = activeTab.columns.flat().find((p) => p.paneId === paneId) ?? activeTab.columns.flat()[0]
    return pane?.status === 'connected' ? pane.sessionId : pane?.sessionId
  }, [activeTab, activePaneId])

  const sendToActiveTerminal = useCallback(
    (text: string) => {
      if (activeSessionId) window.termite.ssh.write(activeSessionId, text)
    },
    [activeSessionId]
  )

  const value: AppState = {
    view, setView,
    hosts, keys, snippets, forwards, activeForwards, settings,
    runbooks, runs, refreshRunbooks, runRunbook, cancelRun,
    aiSeed,
    askAI: (seed: AiSeed) => { setAiSeed(seed); setAiOpen(true) },
    clearAiSeed: () => setAiSeed(null),
    aiSubject,
    setAiSubject,
    tabs, activeTabId, setActiveTabId,
    aiOpen, setAiOpen,
    transfers, toasts, toast,
    refreshHosts, refreshKeys, refreshSnippets, refreshForwards,
    saveSettings,
    openTerminal, openLocalTerminal, hostById, duplicateTerminal, broadcastTabs, toggleBroadcast, broadcastTerminalInput,
    openSftp, closeTab, updateTab,
    updatePane, splitPane, closePane, activePaneId, setActivePane,
    activeSessionId,
    sendToActiveTerminal,
    activeTab,
    hostKeyPrompt,
    answerHostKey
  }

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useApp(): AppState {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useApp outside provider')
  return ctx
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

export function formatDate(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
