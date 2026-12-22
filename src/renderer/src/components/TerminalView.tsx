import { useEffect, useRef, useState, type JSX } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import { useApp, type Tab, type TermPane } from '../state'
import { getTerminalTheme } from '../themes'
import { IconCopy, IconExternalLink, IconPaste, IconSearch, IconX } from '../icons'

/**
 * Reduce a URL as it appears on screen to the link it actually is.
 *
 * The same login URL routinely shows up twice in the scrollback in different
 * shapes: printed plainly by the program, and echoed back by the shell with its
 * punctuation backslash-escaped. Treating those as two links made dismissing one
 * pointless — the other was offered on the next byte of output, which is what
 * made `/login` loop. Escaping also has to come off before the link is opened,
 * since a browser handed `authorize\?device\=X` gets a URL that does not work.
 *
 * Trailing punctuation goes too: prose tends to end a sentence after a link.
 */
function normaliseAuthUrl(raw: string): string {
  return raw.replace(/\\(?=[?&=;:,.#])/g, '').replace(/[),.;]+$/, '')
}

/** #rrggbb → rgba(...) with alpha, for glass mode */
function withAlpha(hex: string | undefined, alpha: number): string {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return hex ?? '#0d1117'
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function isGlass(): boolean {
  return document.documentElement.dataset.glass === 'true'
}

function themedBackground(themeId: string): { theme: ReturnType<typeof getTerminalTheme>['theme']; bg: string } {
  const base = getTerminalTheme(themeId).theme
  if (!isGlass()) return { theme: base, bg: base.background ?? '#0d1117' }
  const bg = withAlpha(base.background, 0.92)
  return { theme: { ...base, background: bg }, bg }
}

function startupInput(host: ReturnType<typeof useApp>['hosts'][number] | undefined): string {
  if (!host) return ''
  const pairs = (host.environment ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
  const windows = host.os === 'windows'
  const env = pairs.map((line) => {
    const at = line.indexOf('=')
    const key = line.slice(0, at).trim().replace(/[^A-Za-z0-9_]/g, '')
    const value = line.slice(at + 1)
    return windows ? `$env:${key}='${value.replace(/'/g, "''")}'` : `export ${key}='${value.replace(/'/g, "'\\''")}'`
  })
  const commands = [...env, host.startupCommand?.trim() ?? ''].filter(Boolean)
  return commands.length ? `${commands.join(windows ? '; ' : '\n')}\r` : ''
}

interface Props {
  tab: Tab
  pane: TermPane
  visible: boolean
  active: boolean
  showActiveRing: boolean
}

/** One terminal pane — owns its own SSH session to the tab's host. */
export default function TerminalPane({ tab, pane, visible, active, showActiveRing }: Props): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const startedRef = useRef(false)
  const copyRef = useRef<() => void>(() => undefined)
  const pasteRef = useRef<(submit?: boolean) => void>(() => undefined)
  const searchRef = useRef<() => void>(() => undefined)
  const webglRef = useRef<WebglAddon | null>(null)
  /**
   * Login URLs already dealt with — dismissed, or submitted against.
   *
   * The scan reads the last 80 rendered rows, and a URL stays in those rows long
   * after it has been used. Without this, dismissing the banner cleared it for
   * exactly as long as it took the next byte of output to arrive, and the paste
   * that completes a login re-triggered the scan on its own echo: the banner came
   * straight back, which is what made `/login` unusable.
   */
  const handledAuthUrls = useRef<Set<string>>(new Set())
  const [selectionLength, setSelectionLength] = useState(0)
  const [authUrl, setAuthUrl] = useState('')
  const [overlay, setOverlay] = useState<
    null | { kind: 'reconnecting' | 'failed' | 'ended'; detail?: string }
  >(null)
  const overlayRef = useRef<typeof overlay>(null)
  overlayRef.current = overlay
  const reconnectNowRef = useRef<() => void>(() => undefined)
  const { settings, hosts, updatePane, setActivePane, closePane, broadcastTerminalInput, toast } = useApp()
  const settingsRef = useRef(settings)
  settingsRef.current = settings

  // create terminal + connect once
  useEffect(() => {
    if (startedRef.current || !containerRef.current) return
    startedRef.current = true

    const term = new Terminal({
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      cursorStyle: settings.cursorStyle,
      cursorBlink: settings.cursorBlink,
      scrollback: settings.scrollback,
      theme: themedBackground(settings.terminalTheme).theme,
      allowTransparency: true,
      allowProposedApi: true,
      // Draw Powerline glyphs (U+E0B0–E0B7) and box-drawing characters
      // pixel-perfectly without depending on a GPU-backed renderer.
      customGlyphs: true
    })
    const fit = new FitAddon()
    term.loadAddon(fit)

    // The GPU renderer. @xterm/addon-webgl was already a dependency and the docs
    // claimed it was in use, but nothing ever loaded it, so every session was
    // running on the DOM renderer — a node per cell, repainted on each echoed
    // character. It must be attached after open(), and it can lose its context
    // (GPU reset, driver crash, too many live contexts across split panes), in
    // which case the addon is disposed and xterm falls back to the DOM renderer
    // on its own rather than freezing on a dead canvas.
    const attachRenderer = (): void => {
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => {
          webglRef.current = null
          webgl.dispose()
        })
        term.loadAddon(webgl)
        webglRef.current = webgl
      } catch {
        // No WebGL available; the DOM renderer still works.
      }
    }
    // Custom link provider that sees URLs across wrapped rows — soft-wrapped OR
    // hard-wrapped (CLIs like `claude login` print long OAuth URLs with real
    // newlines). Contiguous full-width rows are treated as one paragraph, so the
    // whole multi-line URL underlines as a single link and opens joined.
    const URL_RE = /https?:\/\/[^\s"'`<>()[\]{}]+/g
    term.registerLinkProvider({
      provideLinks: (rowNum, cb) => {
        try {
          const buf = term.buffer.active
          const row0 = rowNum - 1
          let start = row0
          while (start > 0 && (buf.getLine(start - 1)?.translateToString(true).length ?? 0) === term.cols) {
            start--
          }
          let end = row0
          while (end < buf.length - 1 && (buf.getLine(end)?.translateToString(true).length ?? 0) === term.cols) {
            end++
          }
          let joined = ''
          const offsets: number[] = []
          for (let r = start; r <= end; r++) {
            offsets.push(joined.length)
            joined += buf.getLine(r)?.translateToString(true) ?? ''
          }
          const toCoord = (off: number): { x: number; y: number } => {
            let i = offsets.length - 1
            while (i > 0 && offsets[i] > off) i--
            return { x: off - offsets[i] + 1, y: start + i + 1 }
          }
          const links: {
            range: { start: { x: number; y: number }; end: { x: number; y: number } }
            text: string
            activate: (e: MouseEvent, text: string) => void
          }[] = []
          for (const m of joined.matchAll(URL_RE)) {
            const s = m.index ?? 0
            const sc = toCoord(s)
            const ec = toCoord(s + m[0].length - 1)
            if (rowNum < sc.y || rowNum > ec.y) continue
            links.push({
              range: { start: sc, end: ec },
              text: m[0],
              activate: (_e, text) => window.termite.openExternal(text)
            })
          }
          cb(links.length ? links : undefined)
        } catch {
          cb(undefined)
        }
      }
    })
    const search = new SearchAddon()
    term.loadAddon(search)
    term.open(containerRef.current)
    attachRenderer()
    fit.fit()
    termRef.current = term
    fitRef.current = fit

    // --- clipboard: Windows Terminal semantics ---
    // Ctrl+C with a selection → copy (no SIGINT); without → SIGINT as normal.
    // Ctrl+V / Ctrl+Shift+V → paste. Ctrl+Shift+C → copy. Cmd variants on macOS.
    // TUI apps (ink spinners, htop, vim) redraw the rows under a selection several
    // times a second, which can invalidate the selection's text between mouse-up and
    // Ctrl+C. Stash the text the moment the selection is made so copy always has it.
    let stashedSelection = ''
    let stashedAt = 0
    const STASH_TTL = 15_000
    const effectiveSelection = (): string => {
      const live = term.getSelection()
      if (live.trim().length > 0) return live
      if (stashedSelection && Date.now() - stashedAt < STASH_TTL) return stashedSelection
      return ''
    }
    const copySelection = (): void => {
      try {
        const sel = effectiveSelection()
        // never clobber the clipboard with an empty/whitespace-only selection
        if (sel.trim().length > 0) {
          window.termite.clipboard.writeText(sel)
          // visible confirmation — also our diagnostic signal: copy without a
          // toast means the keystroke never reached the terminal at all
          toast(`Copied ${sel.length} characters`)
          setSelectionLength(0)
        }
        // consume the stash so a later Ctrl+C without a visible selection
        // sends SIGINT as expected instead of silently re-copying
        stashedSelection = ''
        // selection stays visible after copy (Windows Terminal behavior)
      } catch (err) {
        toast(`Copy failed: ${err instanceof Error ? err.message : err}`, 'error')
      }
    }
    const pasteClipboard = (submit = false): void => {
      try {
        const text = window.termite.clipboard.readText()
        if (!text) {
          toast('Clipboard is empty', 'warn')
          return
        }
        const lines = text.replace(/\r\n/g, '\n').split('\n')
        if (lines.length > 2 && !confirm(`Paste ${lines.length} lines into ${tab.title}?\n\nThe remote shell may execute them immediately.`)) {
          term.focus()
          return
        }
        term.paste(submit ? text.trim() : text)
        if (submit) term.input('\r')
        term.focus()
      } catch (err) {
        toast(`Paste failed: ${err instanceof Error ? err.message : err}`, 'error')
      }
    }
    copyRef.current = copySelection
    pasteRef.current = pasteClipboard
    searchRef.current = () => {
      const query = prompt('Find in terminal')
      if (query) {
        const found = search.findNext(query, { caseSensitive: false, incremental: false })
        if (!found) toast(`No terminal matches for “${query}”`, 'warn')
      }
      term.focus()
    }
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true
      const mod = ev.ctrlKey || ev.metaKey
      if (!mod) return true
      if (ev.code === 'KeyC' && (ev.shiftKey || effectiveSelection().length > 0)) {
        ev.preventDefault()
        copySelection()
        return false
      }
      if (ev.code === 'KeyV') {
        ev.preventDefault() // stop the native paste so it doesn't double up
        pasteClipboard()
        return false
      }
      if (ev.code === 'KeyF') {
        ev.preventDefault()
        searchRef.current()
        return false
      }
      return true
    })

    term.onSelectionChange(() => {
      const sel = term.getSelection()
      if (sel.trim().length > 0) {
        stashedSelection = sel
        stashedAt = Date.now()
        setSelectionLength(sel.length)
        if (settingsRef.current.copyOnSelect) window.termite.clipboard.writeText(sel)
      }
    })

    term.writeln(`\x1b[38;5;36m● Termite\x1b[0m connecting to \x1b[1m${tab.title}\x1b[0m ...`)

    // ---- connection lifecycle with auto-reconnect ----
    // A dropped link (laptop sleep, flaky wifi, server reboot) retries with
    // exponential backoff; a clean `exit` or a first-connect failure (possibly
    // bad auth — never hammer that) waits for the user instead.
    const RECONNECT_MAX = 6
    let unsubData: (() => void) | null = null
    let disposed = false
    let retries = 0
    let retryTimer: number | null = null
    let everConnected = false
    let startupToastShown = false
    const sessionIdRef = { current: undefined as string | undefined }

    // auth-url detection, throttled: scanning 80 rendered rows per output chunk
    // stalled the renderer under fast output
    let scanQueued = false
    const scanForAuthUrl = (): void => {
      const buf = term.buffer.active
      const first = Math.max(0, buf.length - 80)
      const paragraphs: string[] = []
      let paragraph = ''
      for (let row = first; row < buf.length; row++) {
        const line = buf.getLine(row)?.translateToString(true) ?? ''
        paragraph += line
        if (line.length < term.cols) {
          paragraphs.push(paragraph)
          paragraph = ''
        }
      }
      if (paragraph) paragraphs.push(paragraph)
      const urls = paragraphs.flatMap((text) => text.match(/https?:\/\/[^\s"'`<>]+/g) ?? [])
      const candidate = [...urls]
        .reverse()
        .map(normaliseAuthUrl)
        .find((url) => /oauth|authorize|login|device/i.test(url) && !handledAuthUrls.current.has(url))
      if (candidate) setAuthUrl(candidate)
    }
    const queueAuthScan = (): void => {
      if (scanQueued) return
      scanQueued = true
      window.setTimeout(() => {
        scanQueued = false
        if (!disposed) scanForAuthUrl()
      }, 400)
    }

    const connect = (): void => {
      if (disposed) return
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      const isReconnect = everConnected
      setOverlay(isReconnect ? { kind: 'reconnecting', detail: `attempt ${Math.max(retries, 1)} of ${RECONNECT_MAX}` } : null)
      updatePane(tab.id, pane.paneId, { status: 'connecting' })
      window.termite.ssh
        .connect(tab.hostId, term.cols, term.rows)
        .then((sessionId) => {
          if (disposed) {
            window.termite.ssh.disconnect(sessionId)
            return
          }
          sessionIdRef.current = sessionId
          retries = 0
          setOverlay(null)
          updatePane(tab.id, pane.paneId, { sessionId, status: 'connected' })
          unsubData?.()
          unsubData = window.termite.ssh.onData(sessionId, (data) => {
            term.write(data)
            queueAuthScan()
          })
          void window.termite.ssh.subscribe(sessionId).then((initialOutput) => {
            if (initialOutput) term.write(initialOutput)
          })
          window.termite.ssh.resize(sessionId, term.cols, term.rows)
          if (isReconnect) term.writeln(`\x1b[32m⟳ Reconnected to ${tab.title}.\x1b[0m`)
          everConnected = true
          const startup = startupInput(hosts.find((host) => host.id === tab.hostId))
          if (startup) {
            window.termite.ssh.write(sessionId, startup)
            if (!startupToastShown) {
              startupToastShown = true
              toast(`Startup command sent to ${tab.title}`)
            }
          }
          term.focus()
        })
        .catch((err) => {
          if (disposed) return
          const msg = err?.message?.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') ?? String(err)
          term.writeln(`\r\n\x1b[31m✗ Connection failed:\x1b[0m ${msg}`)
          updatePane(tab.id, pane.paneId, { status: 'error' })
          if (everConnected) {
            scheduleReconnect(msg)
          } else {
            // never auto-retry a first connect: a bad password retried six
            // times is how accounts get locked out
            setOverlay({ kind: 'failed', detail: msg })
            toast(`Connection to ${tab.title} failed: ${msg}`, 'error')
          }
        })
    }

    const scheduleReconnect = (reason?: string): void => {
      if (disposed || retryTimer) return
      if (retries >= RECONNECT_MAX) {
        term.writeln(`\r\n\x1b[31m✗ Gave up after ${RECONNECT_MAX} reconnect attempts.\x1b[0m`)
        setOverlay({ kind: 'failed', detail: reason })
        return
      }
      const delay = Math.min(30000, 1000 * 2 ** retries)
      retries++
      setOverlay({ kind: 'reconnecting', detail: `attempt ${retries} of ${RECONNECT_MAX}` })
      term.writeln(
        `\r\n\x1b[33m⟳ Connection lost — reconnecting in ${Math.round(delay / 1000)}s ` +
          `(attempt ${retries}/${RECONNECT_MAX}). Press any key to retry now.\x1b[0m`
      )
      retryTimer = window.setTimeout(connect, delay)
    }
    reconnectNowRef.current = () => {
      retries = 0
      connect()
    }

    // status events tell us how a session ended: clean exit vs dropped link
    const unsubStatus = window.termite.ssh.onStatus((info) => {
      if (disposed || info.sessionId !== sessionIdRef.current) return
      if (info.status === 'disconnected') {
        unsubData?.()
        unsubData = null
        sessionIdRef.current = undefined
        if (info.clean) {
          term.writeln('\r\n\x1b[2mSession ended. Press Enter or click Reconnect to start a new one.\x1b[0m')
          setOverlay({ kind: 'ended' })
        } else {
          scheduleReconnect()
        }
      } else if (info.status === 'error') {
        scheduleReconnect(info.error)
      }
    })

    // input wired once; routes to whichever session is current
    term.onData((data) => {
      if (retryTimer) {
        // any key during the countdown retries immediately
        clearTimeout(retryTimer)
        retryTimer = null
        connect()
        return
      }
      const state = overlayRef.current
      if (state?.kind === 'ended' || state?.kind === 'failed') {
        if (data === '\r') connect()
        return
      }
      const sid = sessionIdRef.current
      if (!sid) return
      window.termite.ssh.write(sid, data)
      broadcastTerminalInput(tab.id, pane.paneId, data)
    })
    // The canvas refits every frame of a layout animation (sidebar toggle, zen
    // mode, window drag), but the REMOTE must only hear the settled size. Each
    // intermediate resize is a SIGWINCH, and a shell with a right-aligned prompt
    // (powerlevel10k etc.) redraws it at every width — leaving a staircase of
    // stale prompts down the scrollback.
    let remoteResize: number | undefined
    term.onResize(({ cols, rows }) => {
      if (remoteResize) clearTimeout(remoteResize)
      remoteResize = window.setTimeout(() => {
        remoteResize = undefined
        const sid = sessionIdRef.current
        if (sid) window.termite.ssh.resize(sid, cols, rows)
      }, 200)
    })

    connect()

    // mark pane active + refocus the terminal whenever it's clicked.
    // (Without the explicit focus() call, clicking back into an already-active
    // pane after using a toolbar button left keyboard focus on that button —
    // making Space "click" the button instead of typing into the terminal.)
    const el = containerRef.current
    const onFocusIn = (): void => setActivePane(tab.id, pane.paneId)
    const onMouseDown = (): void => {
      setActivePane(tab.id, pane.paneId)
      // defer so xterm's own mousedown (selection) runs first
      setTimeout(() => termRef.current?.focus(), 0)
    }
    el.addEventListener('focusin', onFocusIn)
    el.addEventListener('mousedown', onMouseDown)

    // right-click: copy selection if there is one, otherwise paste
    const onContextMenu = (e: MouseEvent): void => {
      e.preventDefault()
      if (effectiveSelection().length > 0) copySelection()
      else pasteClipboard()
    }
    el.addEventListener('contextmenu', onContextMenu)

    return () => {
      disposed = true
      startedRef.current = false
      if (retryTimer) clearTimeout(retryTimer)
      if (remoteResize) clearTimeout(remoteResize)
      reconnectNowRef.current = () => undefined
      el.removeEventListener('contextmenu', onContextMenu)
      el.removeEventListener('focusin', onFocusIn)
      el.removeEventListener('mousedown', onMouseDown)
      unsubStatus()
      unsubData?.()
      term.dispose()
      termRef.current = null
      fitRef.current = null
      copyRef.current = () => undefined
      pasteRef.current = () => undefined
      searchRef.current = () => undefined
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // refit when visible / resized (split layout changes trigger the observer)
  useEffect(() => {
    if (!visible) return
    let frame = 0
    let settle: ReturnType<typeof setTimeout> | undefined

    const applyFit = (): void => {
      frame = 0
      try {
        fitRef.current?.fit()
      } catch {
        /* container may be zero-sized mid-transition */
      }
      // The WebGL renderer caches rendered glyphs in a texture atlas sized to
      // the old cell dimensions. Resizing invalidates it, and the stale atlas is
      // what shows up as smeared or doubled characters after a drag. Clearing it
      // forces the glyphs to be re-rasterised at the new size — done once the
      // drag settles rather than on every frame, since it throws away the cache.
      clearTimeout(settle)
      settle = setTimeout(() => {
        try {
          webglRef.current?.clearTextureAtlas()
        } catch {
          /* renderer disposed or context lost */
        }
      }, 120)
    }

    // A ResizeObserver fires many times per frame while a window is dragged.
    // Refitting on each one thrashes the canvas; coalescing to one per frame is
    // both cheaper and what stops the renderer falling behind its own geometry.
    const doFit = (): void => {
      if (frame) return
      frame = requestAnimationFrame(applyFit)
    }

    applyFit()
    if (active) termRef.current?.focus()
    window.addEventListener('resize', doFit)
    const observer = new ResizeObserver(doFit)
    if (containerRef.current) observer.observe(containerRef.current)

    // Moving the window to a display with a different pixel density invalidates
    // the atlas exactly as a resize does, without changing the element's size.
    const dpr = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    const onDpr = (): void => applyFit()
    dpr.addEventListener('change', onDpr)

    return () => {
      if (frame) cancelAnimationFrame(frame)
      clearTimeout(settle)
      window.removeEventListener('resize', doFit)
      observer.disconnect()
      dpr.removeEventListener('change', onDpr)
    }
  }, [visible, active])

  // live-apply font + theme settings
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontSize = settings.fontSize
    term.options.fontFamily = settings.fontFamily
    term.options.cursorStyle = settings.cursorStyle
    term.options.cursorBlink = settings.cursorBlink
    term.options.theme = themedBackground(settings.terminalTheme).theme
    fitRef.current?.fit()
    // A different font, size or theme means every cached glyph is wrong.
    try {
      webglRef.current?.clearTextureAtlas()
    } catch {
      /* renderer disposed or context lost */
    }
  }, [settings.fontSize, settings.fontFamily, settings.cursorStyle, settings.cursorBlink, settings.terminalTheme, settings.windowEffect])

  const termBg = themedBackground(settings.terminalTheme).bg
  return (
    <div
      className={`terminal-container term-pane ${active && showActiveRing ? 'active' : ''}`}
      style={{ ['--term-bg' as string]: termBg }}
    >
      <div className="terminal-mount" ref={containerRef} />
      {overlay && (
        <div className={`term-overlay ${overlay.kind}`}>
          {overlay.kind === 'reconnecting' ? (
            <>
              <span className="term-overlay-spinner" aria-hidden />
              <span className="term-overlay-text">
                Reconnecting to {tab.title}
                {overlay.detail ? ` — ${overlay.detail}` : ''}
              </span>
              <button className="btn" onMouseDown={(e) => e.preventDefault()} onClick={() => reconnectNowRef.current()}>
                Retry now
              </button>
            </>
          ) : (
            <>
              <span className="term-overlay-text">
                {overlay.kind === 'ended' ? 'Session ended' : `Connection failed${overlay.detail ? `: ${overlay.detail}` : ''}`}
              </span>
              <button
                className="btn primary"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => reconnectNowRef.current()}
              >
                Reconnect
              </button>
            </>
          )}
        </div>
      )}
      {active && (
        <div className="terminal-actions" onMouseDown={(e) => e.preventDefault()}>
          <button
            className="terminal-action"
            title={selectionLength ? `Copy ${selectionLength} selected characters` : 'Select terminal text to copy'}
            disabled={!selectionLength}
            onClick={() => copyRef.current()}
          >
            <IconCopy size={13} /> Copy
          </button>
          <button className="terminal-action" title="Paste from clipboard" onClick={() => pasteRef.current()}>
            <IconPaste size={13} /> Paste
          </button>
          <button className="terminal-action" title="Find in terminal (Ctrl+F)" onClick={() => searchRef.current()}>
            <IconSearch size={13} /> Find
          </button>
        </div>
      )}
      {active && authUrl && (
        <div className="auth-handoff">
          <div className="auth-handoff-copy">
            <strong>Authentication link detected</strong>
            <span>Open it in your browser, finish signing in, then paste the returned code here.</span>
          </div>
          <button
            className="btn primary"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => window.termite.openExternal(authUrl)}
          >
            <IconExternalLink size={14} /> Open browser
          </button>
          <button
            className="btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              handledAuthUrls.current.add(authUrl)
              pasteRef.current(true)
              setAuthUrl('')
            }}
          >
            <IconPaste size={14} /> Paste &amp; submit
          </button>
          <button
            className="icon-btn"
            title="Dismiss"
            onClick={() => {
              handledAuthUrls.current.add(authUrl)
              setAuthUrl('')
            }}
          >
            <IconX size={13} />
          </button>
        </div>
      )}
      {showActiveRing && (
        <button
          className="pane-close"
          title="Close this pane"
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => {
            e.stopPropagation()
            closePane(tab.id, pane.paneId)
          }}
        >
          <IconX size={12} />
        </button>
      )}
    </div>
  )
}
