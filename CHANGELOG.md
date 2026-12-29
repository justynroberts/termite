# Changelog

## 0.14.0 - 2026-12-29

### Local terminals
- Termite now opens shells on this machine as well as over SSH. `Ctrl/Cmd+Shift+T`,
  the **+** at the end of the tab strip, the terminal button in the Hosts header or
  the empty-state button opens one. Local tabs split, duplicate, search, record and
  feed the AI copilot like any SSH tab, and they come back with the workspace on
  relaunch.
- The default shell is your login shell (`$SHELL -l`) on macOS and Linux, and
  PowerShell 7 (falling back to Windows PowerShell) on Windows. Settings →
  Terminal → **Local shell** takes a name on PATH or a full path, with arguments.
  A shell that is not found says so in the tab instead of failing silently.
- `exit` in a split pane collapses it; in the last pane it leaves a
  **Restart shell** button. Local tabs never auto-reconnect and have no tmux
  Share button.
- Shells see `TERM=xterm-256color`, `COLORTERM=truecolor` and
  `TERM_PROGRAM=Termite`; Electron's own variables are kept out of their
  environment.

### Fixes
- `Ctrl+Shift+T` inside a focused terminal no longer also sends `^T`
  (transpose) to the shell.
- 0.13.0 shipped for Windows only. 0.14.0 is out for macOS (signed and
  notarised, universal) and Linux (AppImage and .deb, x64 and arm64) again.

## 0.13.0 - 2026-12-23

### Session recording — press Record, get a video
- A **Record** button on every terminal tab captures the session and, on Stop,
  automatically renders it to a video file — MP4/H.264 where the platform allows
  (plays inline in Slack, Teams and browsers), WebM otherwise. No ffmpeg, no
  external tools: the capture is replayed through an offscreen terminal and
  encoded in-app. A pulsing REC badge makes an armed tab unmistakable, and a
  progress bar tracks the render, with one-click reveal-in-folder when it lands.
- Idle time is compressed while rendering (any silence longer than 2 seconds is
  capped at 2), so an hour of mostly-quiet work renders as a short, watchable
  clip. Verified against a live SSH session end to end.
- A new **Recordings** tab under Audit log lists every capture: play, re-render
  at 1×/2×/4×, reveal in folder, delete. A session or app closing mid-recording
  finalises the capture cleanly; render it later from the list.
- Privacy, stated plainly in the UI: recordings are stored only on this machine
  and never uploaded — and anything visible on screen while recording, secrets
  included, ends up in the video.

### Survives laptop sleep
- Closing the lid no longer strands your sessions. Previously nothing told the
  app the machine had slept: on wake the terminal sat frozen for ~45 seconds
  until the SSH keepalive gave up, and the reconnect attempts that had queued
  up during sleep all fired while Wi-Fi was still reassociating — burning the
  whole retry budget against a down network and giving up for good. Now the
  app listens for OS suspend/resume: on wake it drops the dead sockets
  immediately (shells, SFTP and port forwards alike) so reconnection starts
  within seconds, resets every retry budget, and while the OS reports the
  network as down it waits for it to come back instead of counting failures.
  A session that already gave up while the lid was shut retries on its own at
  wake; a session you ended deliberately stays ended. Short lid-bounces under
  30 seconds leave live connections untouched.

### Theme review fixes
- Opening Settings or the Audit log no longer resets your terminals. The tab
  workspace previously unmounted behind those views, which silently started a
  fresh SSH session per pane (scrollback lost) and left the old shell running
  abandoned on the server. Terminals now stay live — scrollback, session and
  all — while you browse Settings, which also means an in-progress recording
  survives a Settings visit.
- Light theme: the AI drawer's frosted surface muddied over dark terminals,
  dropping its text below readable contrast. The drawer is now near-opaque in
  both themes, like modals already were. All ten terminal themes were verified
  live for seams and contrast as part of the same review.
## 0.12.1 - 2026-12-23

### Added
- **Linux builds**: AppImage and .deb for x64 and arm64, both updating themselves like
  the other installers (the .deb through `pkexec dpkg -i`).
- The project site links straight to each file, and leads with the one for your OS.

### Fixed
- 0.12.0 shipped without a macOS build, so macOS installs never saw it. 0.12.1 restores
  the signed, notarised universal dmg and its `latest-mac.yml`.
- The macOS universal build failed on ssh2's optional native addons, which `npm install`
  compiles for the host's Node and which could never load in Electron anyway. They are
  now left out of every package; ssh2 uses its pure-JS path, as it already did.
- The .deb now declares ALSA (`libasound2t64 | libasound2`), without which the app would
  not start on a stock Ubuntu 24.04.
- The empty-state logo was an emoji, drawn as a box on systems without an emoji font.

## 0.12.0 - 2026-12-22

### Shared terminals (tmux)
- **Share** on any connected terminal starts a named tmux session on the host that
  others can join — pair-debug an incident, mentor someone, or have a second pair of
  eyes watch a risky migration live. No relay, no third-party service: tmux on the
  host does the work, so anyone with ordinary SSH access can attach. The dialog hands
  you a ready-made join command (full-control and watch-only variants); from another
  machine running Termite, it's Share → Attach. Shared tabs reconnect into the same
  tmux session after a drop, so the session — and everything running in it — survives
  your laptop's sleep.
- Shares live on a dedicated tmux socket and are tagged, so the attach list shows
  exactly Termite's shared sessions — your personal tmux sessions stay private, and
  shell setups that wrap tmux themselves (zsh4humans' integrated mode) can't confuse
  it. Verified live with two clients mirroring one session.

### Audit log
- Session transcripts now render as readable text: ANSI colour codes, prompt redraws
  and window-title updates are stripped, carriage-return overwrites (progress bars)
  and backspaces are applied — you read what was on screen, not the raw byte stream.
  The AI's "what happened here" answers get the same cleaned text.

## 0.11.0 - 2026-12-22

Three features that make Termite earn the "AI-first" in its tagline.

### Searchable command history across hosts (Ctrl+Shift+R)
- Every command you run in a terminal is captured into a local, cross-host history
  (3000 entries, newest first, deduplicated per host). **Ctrl+Shift+R** opens a search
  palette: type to filter across every host, **Tab** narrows to the current host,
  **Enter** inserts the command at your prompt — it never runs anything for you.
  (Ctrl+R is left alone so the remote shell's own reverse-search still works.)
- Privacy by design: only the command line is stored, never output — and input the
  remote didn't echo back (password prompts, TUI apps) is never recorded, so secrets
  typed blind stay out. Lines starting with a space are skipped, shell-style. One
  click clears everything.

### AI error copilot — "Ask AI why"
- When a command fails with a recognizable error (command not found, permission
  denied, connection refused, segfault, tracebacks, …), a quiet chip appears:
  **"That looks like an error — Ask AI why."** One click sends the error plus recent
  terminal context to the AI drawer for a diagnosis and likely fix. Dismissable,
  per-error (it won't nag twice about the same line), and it ignores the error-shaped
  noise that login banners and dotfiles print.
- Select any terminal output and a new **Explain** button sends just that selection
  to the AI for a walkthrough.

### Runbook variables + smarter AI drafting
- Runbook step commands can now use `{{variable}}` placeholders. Run a runbook and a
  form asks for each value first (with per-variable descriptions and defaults you can
  set in the editor); values are substituted verbatim into commands before anything
  touches a host, and a missing value refuses the whole run up front. The run view
  shows which values a run used.
- **Draft with AI** now generates variable-aware runbooks: it proposes `{{variables}}`
  with descriptions and defaults, and sets sensible per-step timeouts.

## 0.10.2 - 2026-12-22

- Toggling the menu / sidebar (or any animated layout change) no longer smears a staircase
  of stale right-aligned prompts down the terminal: the canvas still refits every frame,
  but the remote host is only told the settled size, so the shell redraws its prompt once
  instead of at every intermediate width.

## 0.10.1 - 2026-12-22

- The store (hosts, keys, pins, settings) is snapshotted automatically the first time a
  new version runs, before anything reads or migrates it — the five newest snapshots are
  kept in `store-backups` next to the store, so no upgrade can silently lose your data.
- Fixed the Windows release build in CI: electron-builder no longer rebuilds native
  modules (`npmRebuild: false`) — the optional `cpu-features` accelerator doesn't compile
  against Electron 45 and was failing the whole publish, which left the auto-update feed
  without a manifest. ssh2 runs on its pure-JS paths, as local builds already did.

## 0.10.0 - 2026-12-21

Reliability and security overhaul: Termite now survives flaky networks, laptop sleep, and
hostile servers.

### Reliability
- **Terminal auto-reconnect.** A dropped SSH link reconnects with exponential backoff
  (6 attempts, any key retries immediately); scrollback is preserved. Clean `exit`s and
  first-connect failures (possibly bad credentials — never retried automatically) show a
  one-click **Reconnect** instead. The reconnect banner shows live attempt progress.
- **Self-healing SFTP.** File-browser connections transparently reconnect after a drop;
  a failed connection shows a Reconnect banner instead of loading forever. Closing the tab
  mid-connect no longer leaks the connection.
- **Self-healing tunnels.** Port forwards reconnect with backoff when the link drops and
  report restore/give-up as toasts. Remote forwards now bind to loopback by default.
- **Fixed the main-process freezes.** Session transcripts were written to disk synchronously
  for every output chunk — fast output froze every terminal and the UI. Writes are now
  batched (500 ms), runbook output is batched (100 ms) with structural-sharing state updates,
  and session-log search caps per-file reads.
- **Fixed whole-app crashes on dropped connections.** A connection error on SFTP, tunnel,
  jump-host, or runbook connections had no error listener — one network blip could take the
  entire app down. Every connection now handles errors, and a last-resort guard keeps one
  bad socket from killing every open session.
- **Jump hosts**: channel-open timeouts (no more forever-hanging connects), and bastion
  connections are no longer leaked when the target fails.
- **Runbooks**: timed-out or killed steps now count as failures (they previously reported
  success and let the run march on); Cancel aborts hosts still connecting; closing a run tab
  cancels the run and frees its output; early events no longer vanish before the run view opens.
- **Store durability**: writes are atomic, and a corrupt store is set aside for recovery
  instead of being silently overwritten with an empty one.
- Failed SFTP transfers now clear from the transfer bar with an error toast instead of
  sticking forever; Escape in editors asks before discarding unsaved changes; "Save & test"
  for the AI key can no longer get stuck on Testing.

### Security
- **Host key verification is now ask-first.** First contact shows the fingerprint and waits
  for your decision instead of silently trusting (mismatches were already refused).
- **SFTP path traversal blocked**: a malicious server can no longer use crafted filenames
  (`..\`) to write outside the chosen download folder.
- **Secrets are never silently stored in plaintext** when the OS keychain is unavailable —
  saving fails loudly instead.
- Keyboard-interactive auth only answers single password prompts (your password is no longer
  fed into unexpected 2FA prompts); session transcripts now honor the 30-day retention like
  the audit trail; renderer-originated audit entries are allowlisted; renderer sandbox enabled;
  Electron fuses locked down (no RunAsNode / NODE_OPTIONS / inspect, ASAR integrity enforced).
- **Electron 33 → 45** (back in Chromium's security-patch window), Vite 8, electron-builder 26.

### Changed
- AI defaults to Claude Sonnet 5.6; model picker updated to the Claude 5 family.

## 0.8.0 - 2026-08-28

### Added
- **Workspace restoration** remembers open SSH tabs and split-pane topology. Relaunching Termite
  recreates the layout with fresh connections; session IDs and terminal contents are never saved.
- **Per-host startup automation**: optional `KEY=value` environment lines and a multiline startup
  command are applied immediately after login. Linux/macOS and Windows PowerShell syntax are
  generated from the host OS setting.
- **Find in terminal** via the hover toolbar or `Ctrl/Cmd+F` using xterm's scrollback search.

### Safety
- Startup environment values are documented as non-secret configuration; credentials remain in
  Termite's encrypted keychain-backed fields.

## 0.7.0 - 2026-08-28

### Added / Improved
- **Authentication handoff assistant**: when a terminal prints an OAuth or device-login URL
  (including a hard-wrapped, repainting Claude CLI link), Termite presents a Win11-style action
  card with **Open browser** and **Paste & submit**. Signing in no longer depends on selecting a
  giant URL or manually returning a token to the terminal.
- **Visible terminal clipboard controls**: active panes expose Copy and Paste actions on hover,
  alongside the keyboard and right-click flows. Copy reports how many characters were captured.
- **Safe multiline paste**: pasting more than two lines requires confirmation because a remote
  shell may execute the content immediately.
- **Duplicate session**: clone the active SSH tab from the tab-strip action or
  `Ctrl/Cmd+Shift+D`; the duplicate gets an independent connection to the same host.
- **Synchronized input**: broadcast typing to every connected pane in the active split tab. The
  control turns red while armed and is deliberately unavailable until the tab is split.
- All in-app copy actions now use Termite's main-process clipboard bridge rather than the browser
  clipboard API.

## 0.6.4 — 2026-07-25

### Fixed / Added
- **Multi-line URLs are now first-class links.** Replaced the stock link matcher with a
  custom provider that joins URLs across wrapped rows (soft- or hard-wrapped): the entire
  multi-line URL underlines as one link, and a click on any of its rows opens the complete
  URL. Verified end-to-end: clicking row 1 of a 3-row OAuth URL inside a redrawing TUI
  delivered the byte-identical full URL to the default browser.
- **Copy shows a confirmation toast** ("Copied N characters") — instant feedback that the
  copy landed, and a clear signal if a keystroke never reached the terminal.

## 0.6.3 — 2026-07-25

### Fixed
- **Copying from TUI apps (the real copy/paste bug).** CLIs that continuously redraw —
  `claude login`, spinners, htop, vim — invalidated your selection between mouse-up and
  Ctrl+C, so copy grabbed nothing and the keystroke fell through as SIGINT into the app.
  The selection text is now stashed the instant you make it; Ctrl+C / right-click copy use
  the stash (15s TTL, consumed on use, dropped if you click away), so copy works even while
  the app is repainting under your selection.
- **Hard-wrapped URLs now open complete.** OAuth-style URLs printed across multiple lines
  (e.g. the Claude login link) are re-joined across rows when activated, instead of opening
  only the first line as a malformed URL.

## 0.6.2 — 2026-07-25

### Fixed
- **Copy behavior hardened** (verified end-to-end with live input this time): selection stays
  visible after copy (Windows Terminal behavior — a second Ctrl+C re-copies instead of sending
  SIGINT), and empty/whitespace-only selections can no longer clobber the clipboard or eat the
  Ctrl+C. Copy requires a real (non-whitespace) selection; paste, right-click copy/paste,
  Ctrl+Shift+C/V all confirmed working against the system clipboard.

## 0.6.1 — 2026-07-25

### Fixed
- **Copy/paste made bulletproof**: clipboard operations now go through the main process over
  IPC (the renderer-side clipboard module could be unavailable at runtime, silently killing
  both copy and paste). Key handlers are also defensive — a clipboard failure can never break
  terminal input again.
- **Hyperlinks open in your browser**: xterm's link addon opens links via a blank
  `window.open()` that Electron blocked before the URL was known. Links in the terminal now go
  straight to the OS browser; `mailto:` links (e.g. in the About box) open your mail app
  instead of navigating the app window.
- **Runbook connections are force-terminated at end of run**: every SSH channel and client is
  swept closed when a run finishes (success, failure, or cancel), with a 3-second grace before
  the socket is severed — no lingering connections on your servers.

## 0.6.0 — 2026-07-25

### Added
- **About box** — click the 🐜 in the title bar: version + runtime info, author
  (justyn@fintonlabs.com), MIT license. Also summarized at the top of Settings.
- MIT `LICENSE` file; package author metadata.

### Changed (0.5.1–0.5.2, rolled into this release)
- Afacad UI webfont (bundled), larger type scale, runbook editor/run-view spacing polish
- Win11 glass (translucent + blur) on runbook step cards and run steps
- Runbooks panel header aligned with the other sidebar panels
- Four safe starter runbooks seeded: Health check, System update (apt), System update
  (dnf/yum), Docker cleanup (safe prune)

## 0.5.0 — 2026-07-24

### Added
- **Runbooks — multi-host, multi-step orchestration.** Define ordered steps, each with its own
  command/script, target hosts, and options; run the whole thing with live per-host output.
  - Steps run in order; within a step, hosts run **in parallel or one at a time** (rolling)
  - **Fail-fast or continue-on-error** per step; sequential mode stops at the first failed host
  - Per-step **interpreter**: remote login shell (default), `bash -lc`, or **PowerShell**
    (`-EncodedCommand`, quote-safe for Windows hosts); optional per-step timeout
  - Live run view opens as a tab: step timeline, per-host status badges + exit codes,
    collapsible auto-scrolling output, cancel mid-run
  - **✨ Draft with AI**: describe the job ("update all Debian servers, reboot if needed") and
    Claude drafts the steps — pre-checks, the change, verification — for you to review
  - Runs over the same SSH machinery as terminals: keys, agent, jump hosts, host-key pinning

## 0.4.1 — 2026-07-24

### Fixed
- **Nerd Font icon glyphs (web/globe, git branch, folders, …) now render out of the box.**
  The official Symbols Nerd Font Mono (v3.4.0, MIT) is bundled with the app and sits in every
  terminal font stack, so the extended icon set no longer requires a Nerd Font to be installed
  system-wide. The font is preloaded before terminals render so the glyph atlas never caches
  tofu boxes.

## 0.4.0 — 2026-07-22

### Added
- **Powerline glyphs & WebGL renderer.** The terminal now renders on the GPU (WebGL) with
  xterm's `customGlyphs`, which draws the Powerline triangles/half-circles (U+E0B0–E0B7) and
  box-drawing characters pixel-perfectly in any font — powerline prompts (starship, oh-my-zsh
  themes, powerlevel10k separators) just work. Falls back to the DOM renderer if no GPU.
- All font stacks fall back to locally installed Nerd Fonts (Symbols Nerd Font,
  JetBrainsMono NF, …) so the extended icon set (git branch, folders) renders when available;
  existing saved font settings are migrated automatically.

## 0.3.2 — 2026-07-22

### Fixed
- **Copy/paste in the terminal.** The hidden default menu was swallowing `Ctrl+C`/`Ctrl+V`
  before the terminal saw them, and xterm selections aren't DOM selections so the menu's
  Copy copied nothing. The app menu is now removed on Windows/Linux and the terminal handles
  clipboard keys itself, using Electron's native clipboard:
  - `Ctrl+C` with a selection → copy (no SIGINT); without a selection → SIGINT as normal
  - `Ctrl+V` or `Ctrl+Shift+V` → paste; `Ctrl+Shift+C` → copy (Cmd variants on macOS)
  - Right-click → copy selection, or paste when nothing is selected

### Added
- **Copy on select** (Settings → Terminal): PuTTY-style — selecting text copies it immediately.

## 0.3.1 — 2026-07-22

### Fixed
- **Host editing was hard to find and easy to lose**: host/key/snippet/forward action buttons
  are now always visible (brighten on hover) instead of hidden until hover; right-click a host
  to open its editor directly; editor modals no longer close (discarding your changes) when
  clicking outside — use Cancel, Save, or `Esc`.

## 0.3.0 — 2026-07-22

### Added
- **Zen mode** (`Ctrl+Shift+Z`): OS fullscreen with all chrome hidden (title bar, activity bar,
  sidebar, tab strip) — terminals fill the entire screen. Exit via the same shortcut or the
  translucent ✕ pill in the top-right (visible on hover). AI copilot (`Ctrl+K`) and all
  split-pane shortcuts keep working inside zen.

## 0.2.0 — 2026-07-22

### Added
- **Split terminals**: up to 8 panes per tab (max 4 columns × 4 rows), each pane an independent
  SSH session to the tab's host. Split via tab-strip buttons, `Ctrl+Shift+E` (right),
  `Ctrl+Shift+O` (down). Close via hover ✕ on the pane, `Ctrl+Shift+W`, or shell `exit`
  (split panes auto-collapse when their shell terminates).
- Focused-pane accent indicator; AI copilot and snippets target the focused pane.
- Windows 11 native look: Mica/Acrylic window materials with rounded corners and the native
  window-controls overlay; macOS vibrancy. Window effect selector in Settings (Mica/Acrylic/Solid).
- Theme-aware custom title bar showing the active session.
- 10 terminal themes with visual picker; dark/light app theme.
- Bundled webfonts (JetBrains Mono, Fira Code, IBM Plex Mono, Source Code Pro, Inter) with
  font preview in Settings.
- Deployment: app icon, NSIS installer + portable exe (Windows), universal DMG/zip (macOS),
  GitHub Actions release workflow (tag `v*` → installers attached to a GitHub Release).

### Fixed
- Space bar (and other keys) going to the last-clicked toolbar button instead of the terminal:
  toolbar/tab/activity buttons no longer steal keyboard focus, and clicking a terminal pane
  always refocuses its input.
- Contrast pass: brighter secondary text, stronger borders, higher glass opacity for
  readability over bright wallpapers.

## 0.1.0 — 2026-07-22

Initial release: tabbed SSH terminals, host vault with groups/tags and OS-keychain-encrypted
secrets, jump hosts, `~/.ssh/config` import, known-host pinning, ed25519/RSA key generation,
dual-pane SFTP with recursive transfers, local/remote/dynamic (SOCKS5) port forwarding,
snippets, and the Claude-powered AI copilot (natural language → command, explain error,
summarize session).
