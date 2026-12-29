import { useEffect, useRef, useState, type JSX } from 'react'
import { tabStatus, useApp, type View } from './state'
import HostsPanel from './components/HostsPanel'
import KeysPanel from './components/KeysPanel'
import SnippetsPanel from './components/SnippetsPanel'
import ForwardsPanel from './components/ForwardsPanel'
import RunbooksPanel from './components/RunbooksPanel'
import RunbookView from './components/RunbookView'
import SettingsPanel from './components/SettingsPanel'
import TerminalPane from './components/TerminalView'
import SftpView from './components/SftpView'
import AIDrawer from './components/AIDrawer'
import AboutModal from './components/AboutModal'
import TermiteLogo from './components/TermiteLogo'
import AuditPanel from './components/AuditPanel'
import HistoryPalette from './components/HistoryPalette'
import {
  IconForward, IconHistory, IconKey, IconRunbook, IconServer, IconSettings, IconSnippet,
  IconBroadcast, IconDuplicate, IconPlus, IconSplitDown, IconSplitRight, IconTerminal, IconX
} from './icons'
import { formatBytes } from './state'

const NAV: { view: View; icon: JSX.Element; title: string }[] = [
  { view: 'hosts', icon: <IconServer />, title: 'Hosts' },
  { view: 'keys', icon: <IconKey />, title: 'SSH keys' },
  { view: 'snippets', icon: <IconSnippet />, title: 'Snippets' },
  { view: 'runbooks', icon: <IconRunbook />, title: 'Runbooks — orchestrate across hosts' },
  { view: 'audit', icon: <IconHistory />, title: 'Audit log — last 30 days' },
  { view: 'forwards', icon: <IconForward />, title: 'Port forwarding' }
]

export default function App(): JSX.Element {
  const {
    view, setView, tabs, activeTabId, setActiveTabId, closeTab, aiOpen, setAiOpen,
    transfers, toasts, toast, settings, saveSettings, activeTab,
    splitPane, closePane, duplicateTerminal, broadcastTabs, toggleBroadcast, activePaneId,
    hostKeyPrompt, answerHostKey, openLocalTerminal
  } = useApp()

  const [materialSupported, setMaterialSupported] = useState(false)
  const [zen, setZen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)

  useEffect(() => {
    window.termite.windowFx.capabilities().then((c) => setMaterialSupported(c.material))
  }, [])

  // The panel's collapsed state lives in settings so it survives a restart, the
  // same way open tabs and split layouts do — reopening to a layout you did not
  // choose is the thing that makes a collapsible panel annoying.
  const sidebarHidden = settings.sidebarHidden
  // Read through a ref, not the render closure. The global keydown listener is
  // registered in an effect that does not depend on `settings`, so a captured
  // copy goes stale the moment anything is saved: the shortcut then toggles
  // against a value frozen at mount — it collapsed the panel and would never
  // reopen it — and writing `{...staleSettings}` would quietly revert every
  // other preference changed since.
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const setSidebarHidden = (hidden: boolean): void => {
    void saveSettings({ ...settingsRef.current, sidebarHidden: hidden })
  }
  const toggleSidebar = (): void => setSidebarHidden(!settingsRef.current.sidebarHidden)
  const modLabel = window.termite.platform === 'darwin' ? 'Cmd' : 'Ctrl'
  const workspaceHidden = view === 'settings' || view === 'audit'

  const toggleZen = (): void => {
    setZen((z) => {
      const next = !z
      window.termite.windowFx.setFullscreen(next)
      if (next) toast('Zen mode — Ctrl+Shift+Z or the ✕ pill to exit')
      return next
    })
  }

  // apply UI theme + window material to document root / native window
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme
    const glass =
      (materialSupported && settings.windowEffect !== 'solid') || window.termite.platform === 'darwin'
    document.documentElement.dataset.glass = String(glass)
    if (materialSupported) {
      window.termite.windowFx.setMaterial(settings.windowEffect)
    }
    window.termite.windowFx.setOverlay(settings.theme === 'light' ? '#3d4a5c' : '#b3c2d4')
  }, [settings.theme, settings.windowEffect, materialSupported])

  // global shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setAiOpen((v) => !v)
      }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'w' && activeTabId) {
        e.preventDefault()
        maybeCloseTab(activeTabId)
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        toggleZen()
      }
      // Ctrl+Shift+R, not Ctrl+R: the remote shell's own reverse-search stays usable
      if (mod && e.shiftKey && e.key.toLowerCase() === 'r') {
        e.preventDefault()
        setHistoryOpen((v) => !v)
      }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        toggleSidebar()
      }
      // Shift, so Ctrl+T stays readline's transpose-characters in the shell
      if (mod && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault()
        openLocalTerminal()
        return
      }
      if (mod && e.shiftKey && activeTab?.kind === 'terminal') {
        const k = e.key.toLowerCase()
        if (k === 'e') {
          e.preventDefault()
          splitPane(activeTab.id, 'right')
        } else if (k === 'o') {
          e.preventDefault()
          splitPane(activeTab.id, 'down')
        } else if (k === 'w') {
          e.preventDefault()
          const paneId = activePaneId[activeTab.id]
          if (paneId) closePane(activeTab.id, paneId)
        } else if (k === 'd') {
          e.preventDefault()
          duplicateTerminal(activeTab.id)
        }
      }
      if (mod && e.key === 'Tab') {
        e.preventDefault()
        if (tabs.length > 1 && activeTabId) {
          const idx = tabs.findIndex((t) => t.id === activeTabId)
          const next = tabs[(idx + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length]
          setActiveTabId(next.id)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeTabId, activeTab, activePaneId])

  const maybeCloseTab = (id: string): void => {
    const tab = tabs.find((t) => t.id === id)
    if (tab && settings.confirmOnClose && tabStatus(tab) === 'connected') {
      if (!confirm(`Close ${tab.title}? The connection will be terminated.`)) return
    }
    closeTab(id)
  }

  const activeIsSplit =
    activeTab?.kind === 'terminal' && (activeTab.columns?.flat().length ?? 0) > 1

  return (
    <div className={`shell ${zen ? 'zen' : ''} ${aiOpen && settings.aiEnabled ? 'ai-open' : ''}`}>
      {zen && (
        <button className="zen-exit" title="Exit zen mode (Ctrl+Shift+Z)" onClick={toggleZen}>
          <IconX size={13} /> zen
        </button>
      )}
      <div className={`titlebar ${window.termite.platform === 'darwin' ? 'mac' : ''}`}>
        <button className="titlebar-logo" title="About Termite" onClick={() => setAboutOpen(true)}>
          <TermiteLogo size={22} />
        </button>
        <span className="titlebar-title">Termite</span>
        {activeTab && <span className="titlebar-sub">— {activeTab.title}</span>}
        <span className="titlebar-spacer" />
      </div>
      <div className="app">
      <div
        className="activity-bar"
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) e.preventDefault()
        }}
      >
        {NAV.map((n) => (
          <button
            key={n.view}
            // Stays lit while the panel is collapsed: the icon shows which panel
            // is selected, not whether it happens to be open. Losing every
            // highlight left nothing indicating what Cmd+B would bring back.
            className={`activity-btn ${view === n.view ? 'active' : ''} ${view === n.view && sidebarHidden ? 'collapsed' : ''}`}
            title={view === n.view && !sidebarHidden ? `Hide ${n.title.toLowerCase()} (${modLabel}+B)` : n.title}
            onClick={() => {
              if (view === n.view) return toggleSidebar()
              setView(n.view)
              if (sidebarHidden) setSidebarHidden(false)
            }}
          >
            {n.icon}
          </button>
        ))}
        <div className="activity-spacer" />
        <button
          className={`activity-btn ${view === 'settings' ? 'active' : ''}`}
          title="Settings"
          onClick={() => setView('settings')}
        >
          <IconSettings />
        </button>
      </div>

      {view !== 'settings' && view !== 'audit' && (
        <div className={`sidebar ${sidebarHidden ? 'collapsed' : ''}`} aria-hidden={sidebarHidden}>
          {view === 'hosts' && <HostsPanel />}
          {view === 'keys' && <KeysPanel />}
          {view === 'snippets' && <SnippetsPanel />}
          {view === 'runbooks' && <RunbooksPanel />}
          {view === 'forwards' && <ForwardsPanel />}
        </div>
      )}

      <div className="main">
        {view === 'settings' && <SettingsPanel />}
        {view === 'audit' && <AuditPanel />}
        {/* The tab workspace must stay mounted beneath settings/audit:
            unmounting it disposes every xterm and forces a fresh SSH
            session per pane while the old one leaks in the main process. */}
        <>
            {tabs.length > 0 && (
              <div
                className={`tab-strip${workspaceHidden ? ' workspace-hidden' : ''}`}
                // never let toolbar clicks steal keyboard focus from the terminal
                onMouseDown={(e) => {
                  if ((e.target as HTMLElement).closest('button')) e.preventDefault()
                }}
              >
                {tabs.map((tab) => (
                  <button
                    key={tab.id}
                    className={`tab ${tab.id === activeTabId ? 'active' : ''}`}
                    onClick={() => setActiveTabId(tab.id)}
                    onAuxClick={(e) => e.button === 1 && maybeCloseTab(tab.id)}
                  >
                    <span className={`tab-status ${tabStatus(tab)}`} />
                    <span className="tab-title">{tab.title}</span>
                    <span
                      className="tab-close"
                      onClick={(e) => {
                        e.stopPropagation()
                        maybeCloseTab(tab.id)
                      }}
                    >
                      <IconX size={12} />
                    </span>
                  </button>
                ))}
                <button
                  className="icon-btn tab-new"
                  title="New local terminal (Ctrl+Shift+T)"
                  onClick={openLocalTerminal}
                >
                  <IconPlus size={15} />
                </button>
                {activeTab?.kind === 'terminal' && (
                  <div className="tab-strip-actions">
                    <button
                      className="icon-btn"
                      title="Duplicate session (Ctrl+Shift+D)"
                      onClick={() => duplicateTerminal(activeTab.id)}
                    >
                      <IconDuplicate size={15} />
                    </button>
                    {activeIsSplit && (
                      <button
                        className={`icon-btn ${broadcastTabs.has(activeTab.id) ? 'broadcast-active' : ''}`}
                        title="Synchronized input — type in every pane"
                        onClick={() => toggleBroadcast(activeTab.id)}
                      >
                        <IconBroadcast size={15} />
                      </button>
                    )}
                    <button
                      className="icon-btn"
                      title="Split right (Ctrl+Shift+E)"
                      onClick={() => splitPane(activeTab.id, 'right')}
                    >
                      <IconSplitRight size={15} />
                    </button>
                    <button
                      className="icon-btn"
                      title="Split down (Ctrl+Shift+O)"
                      onClick={() => splitPane(activeTab.id, 'down')}
                    >
                      <IconSplitDown size={15} />
                    </button>
                    {activeIsSplit && (
                      <button
                        className="icon-btn"
                        title="Close pane (Ctrl+Shift+W)"
                        onClick={() => {
                          const paneId = activePaneId[activeTab.id]
                          if (paneId) closePane(activeTab.id, paneId)
                        }}
                      >
                        <IconX size={14} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className={`content${workspaceHidden ? ' workspace-hidden' : ''}`}>
              {tabs.length === 0 && (
                <div className="empty-state" style={{ position: 'absolute', inset: 0 }}>
                  <TermiteLogo size={52} />
                  <h2>Termite</h2>
                  <div>Double-click a host to open a terminal, or work on this machine.</div>
                  <button className="btn" onClick={openLocalTerminal}>
                    <IconTerminal size={14} /> Open a local terminal
                  </button>
                  <div className="shortcuts">
                    <div><span>Local terminal</span><kbd>Ctrl Shift T</kbd></div>
                    <div><span>AI Copilot</span><kbd>Ctrl K</kbd></div>
                    <div><span>Hide side panel</span><kbd>Ctrl B</kbd></div>
                    <div><span>Zen mode</span><kbd>Ctrl Shift Z</kbd></div>
                    <div><span>Split right</span><kbd>Ctrl Shift E</kbd></div>
                    <div><span>Split down</span><kbd>Ctrl Shift O</kbd></div>
                    <div><span>Close pane</span><kbd>Ctrl Shift W</kbd></div>
                    <div><span>Duplicate session</span><kbd>Ctrl Shift D</kbd></div>
                    <div><span>Close tab</span><kbd>Ctrl W</kbd></div>
                    <div><span>Next tab</span><kbd>Ctrl Tab</kbd></div>
                  </div>
                </div>
              )}
              {tabs.map((tab) => (
                <div key={tab.id} className={`content-pane ${tab.id === activeTabId ? 'visible' : ''}`}>
                  {tab.kind === 'terminal' ? (
                    <div className="split-root">
                      {(tab.columns ?? []).map((col, ci) => (
                        <div className="split-col" key={ci}>
                          {col.map((pane) => (
                            <TerminalPane
                              key={pane.paneId}
                              tab={tab}
                              pane={pane}
                              visible={tab.id === activeTabId}
                              active={activePaneId[tab.id] === pane.paneId}
                              showActiveRing={(tab.columns?.flat().length ?? 0) > 1}
                            />
                          ))}
                        </div>
                      ))}
                    </div>
                  ) : tab.kind === 'runbook' ? (
                    <RunbookView tab={tab} visible={tab.id === activeTabId} />
                  ) : (
                    <SftpView tab={tab} visible={tab.id === activeTabId} />
                  )}
                </div>
              ))}
              {transfers.length > 0 && (
                <div className="transfer-bar">
                  {transfers.slice(-4).map((t) => (
                    <div key={t.transferId} className="transfer-item">
                      <div className="row">
                        <span>
                          {t.kind === 'upload' ? '↑' : '↓'} {t.filename}
                        </span>
                        <span style={{ color: 'var(--text-2)' }}>
                          {t.done ? 'done' : `${formatBytes(t.transferred)} / ${formatBytes(t.total)}`}
                        </span>
                      </div>
                      <div className="progress-track">
                        <div
                          className="progress-fill"
                          style={{ width: `${t.total ? Math.min(100, (t.transferred / t.total) * 100) : 100}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
        </>
      </div>

      {aiOpen && settings.aiEnabled && <AIDrawer />}
      {settings.aiEnabled && (
        <button
          className={`ai-edge-tab ${aiOpen ? 'open' : ''}`}
          title="Termite AI (Ctrl+K)"
          aria-label="Toggle Termite AI"
          onClick={() => setAiOpen((value) => !value)}
        >
          <TermiteLogo size={19} />
          <span>AI</span>
        </button>
      )}
      {aboutOpen && <AboutModal onClose={() => setAboutOpen(false)} />}

      {historyOpen && (
        <HistoryPalette
          currentHostId={activeTab?.kind === 'terminal' ? activeTab.hostId : null}
          onClose={() => setHistoryOpen(false)}
          onInsert={(cmd) => {
            const tab = activeTab
            if (tab?.kind !== 'terminal') {
              toast('Open a terminal tab to insert a command', 'warn')
              return
            }
            const panes = tab.columns?.flat() ?? []
            const pane = panes.find((p) => p.paneId === activePaneId[tab.id]) ?? panes[0]
            if (!pane?.sessionId) {
              toast('No connected session in this tab', 'warn')
              return
            }
            // insert at the prompt, never run — the remote echoes it for editing
            window.termite.ssh.write(pane.sessionId, cmd)
            setTimeout(() => {
              for (const el of document.querySelectorAll<HTMLTextAreaElement>(
                '.terminal-mount .xterm-helper-textarea'
              )) {
                if (el.offsetParent) {
                  el.focus()
                  break
                }
              }
            }, 0)
          }}
        />
      )}

      {hostKeyPrompt && (
        <div className="modal-backdrop">
          <div className="modal" style={{ width: 480 }}>
            <div className="modal-header">Verify new host</div>
            <div className="modal-body">
              <p style={{ margin: '0 0 10px' }}>
                First connection to <strong>{hostKeyPrompt.host}</strong>. Its identity can't be
                verified automatically — check the fingerprint against one you got from the
                server's administrator (or trust it if this is your own machine).
              </p>
              <code className="inline select-text" style={{ display: 'block', wordBreak: 'break-all', padding: '7px 9px' }}>
                {hostKeyPrompt.fingerprint}
              </code>
              <p style={{ margin: '10px 0 0', color: 'var(--text-2)', fontSize: 12.5 }}>
                Trusting pins this key — Termite will warn loudly if it ever changes.
              </p>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => answerHostKey(false)}>Cancel connection</button>
              <button className="btn primary" onClick={() => answerHostKey(true)}>Trust &amp; connect</button>
            </div>
          </div>
        </div>
      )}

      <div className="toast-stack">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
      </div>
    </div>
  )
}
