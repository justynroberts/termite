# Architecture

Termite is an Electron app: a terminal client with fleet runbooks and an
optional bring-your-own-key LLM. electron-vite builds three bundles from
`src/`, and the boundary between them is the main thing to understand.

## Commands

```bash
npm install
npm run dev            # hot-reload dev mode
npm run typecheck      # both tsconfigs (web + node); there is no test suite or linter
npm run build          # electron-vite build → out/

npm run package:mac:signed   # the macOS release: sign, notarise, staple, refresh latest-mac.yml, rewrite site links
npm run package:linux        # AppImage + .deb, x64 + arm64; builds from macOS
npm run package:win          # Windows installer + portable (normally CI does this)
npm run icon                 # regenerate build/icon.png
```

`typecheck` is the only automated check, and CI runs it before packaging. To
see a change working, run `npm run dev`. To check a Linux package, install the
.deb in an `ubuntu:24.04` container under `xvfb-run` and launch `termite
--no-sandbox`.

## Process layout

- **`src/main/`** (Node). Owns every secret and every socket.
  - `index.ts` creates the windows and wires the pieces together.
  - `ipc.ts` is the only place `ipcMain` handlers are registered. Channels are
    namespaced `hosts:`, `ssh:`, `sftp:`, `runbooks:`, `ai:` and so on.
  - `ssh/SSHManager.ts` holds the ssh2 clients, shells, SFTP sessions and port
    forwards. It is an EventEmitter, and `ipc.ts` relays its events to the
    renderer. Local shells (node-pty) live in the same class, in `locals`,
    sharing the session id space: the renderer opens one with host id
    `LOCAL_HOST_ID` and every other call (`write`, `resize`, `subscribe`,
    `closeShell`) branches on the id. `ssh/localShell.ts` resolves the shell
    and its environment.
- **`src/preload/index.ts`**. The typed `TermiteAPI` bridge (`window.api`),
  with `contextIsolation` on. Adding a feature means changing three files
  together: the handler in `ipc.ts`, the method in preload, and the types in
  `src/shared/types.ts`.
- **`src/renderer/`** (React 18, no router). `state.tsx` is a single context
  holding hosts, tabs, split panes, runbook runs and the AI drawer.
  `components/TerminalView.tsx` wraps xterm.js: the WebGL addon, the custom
  wrapped-URL link provider, the clipboard stash, and the auth-handoff
  detector. The `@` alias maps to `src/renderer/src`.

### Rules that hold the design together

- **The renderer never sees a stored secret.** `store.ts` encrypts passwords,
  keys, passphrases and the API key with `safeStorage` (`enc:v1:` prefix).
  `listHosts()` masks passwords as `•••`, and `saveHost` treats `•••` as "keep
  the stored value". Keep both halves of that when adding a secret field.
- **Shell output is buffered until the renderer subscribes.** `ssh:connect`
  returns a session id, output collects in `pendingOutput` until `ssh:subscribe`,
  and after that it streams on the per-session channel `ssh:data:<id>`. Without
  this, the login banner is lost to a race.
- **AI context is assembled in main.** `ai:run` takes the focused session's
  ring buffer (`getRecentOutput`, capped at 64 KB with a running byte count, not
  an O(n) trim). `runAI` in `ai.ts` keeps only the last 12,000 characters.
  Runbook transcripts are built by `renderer/src/runContext.ts`, which fills in
  failures before successes under an 11,000-character budget so the summary
  survives the cut.
- **Runbooks** (`main/runbooks.ts`, `RunbookRunner`) open their own exec
  channels and do not use interactive shells. Steps run in order; within a
  step, hosts run in parallel or rolling. `wrapCommand` handles quoting:
  `bash -lc` with single-quote escaping, PowerShell with `-EncodedCommand`
  (base64 UTF-16LE). Progress comes back as `runbook:event`.
- **Local persistence**:
  - `termite-store.json` in userData, with the five newest pre-upgrade
    snapshots in `store-backups/`.
  - `activity/` for session transcripts and `audit.jsonl`, both kept 30 days.
  - `history.ts` for command lines only, never output.
- **Updates** (`updater.ts`) use electron-updater against GitHub Releases. The
  check is skipped while a runbook or transfer is in flight. The app never
  restarts without asking.
  - `selfInstallBlockedBy()` detects the two builds that cannot replace
    themselves, the portable exe and an unsigned macOS build, before
    downloading anything.
  - Linux AppImage and .deb builds self-update; the .deb goes through
    `pkexec dpkg -i`, using the `package-type` marker that electron-builder
    writes.

## Releasing

Releases are cut locally, and only when asked.

1. Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
2. Commit.
3. Run `npm run package:mac:signed` and `npm run package:linux`.
4. Create the GitHub release with the mac and Linux files:
   - mac: dmg, zip, `latest-mac.yml`, blockmaps
   - Linux: AppImages, debs, `latest-linux.yml`, `latest-linux-arm64.yml`

   Creating the release creates the `v*` tag.
5. The tag push starts `.github/workflows/release.yml`. That workflow is
   **Windows-only** by design: it adds the installers and `latest.yml` to the
   existing release and leaves the mac files alone. electron-builder will not
   publish into a release older than two hours. To backfill an older tag,
   download the run's artifacts and attach them with `gh release upload`.

Things not to "fix":

- **`CSC_NAME` is the bare identity name.** electron-builder rejects the
  `Developer ID Application:` prefix; `scripts/sign-dmg.js` adds it back for
  `codesign`.
- **`refresh-update-metadata.js` runs after the build, not as a hook.**
  Stapling rewrites the dmg after electron-builder has hashed it, and
  `latest-mac.yml` does not exist yet when the last hook fires.
- **Native addons are excluded on purpose.** `build.files` leaves out
  ssh2's optional native addons (`cpu-features`, `sshcrypto.node`).
  `npm install` compiles them for the host's Node, not Electron, so they can
  never load in the app (ssh2 falls back to pure JS), and keeping them breaks
  the universal macOS merge. `npmRebuild` is `false` for the same reason.
- **node-pty callbacks must never throw, and quit waits for the ptys.** Its
  native side uses C++ exceptions, so a JS error in `onData`/`onExit` aborts
  the process, and a pty still alive at quit fires `onExit` during Node's
  teardown with the same result (SIGABRT). `before-quit` holds the quit once
  and awaits `shutdownLocals()`.
- **node-pty prebuilds are per platform package.** `asarUnpack` takes
  `@lydell/node-pty-*`, each platform's `files` drops the other platforms'
  packages, and `mac.x64ArchFiles` covers the darwin packages so the universal
  merge accepts two single-arch `pty.node` files. The package scripts run
  `fetch-pty-prebuilds.mjs` first.
- **Test builds need ad-hoc signing.** An unsigned mac build with flipped fuses
  is SIGKILLed on Apple silicon: run `codesign --force --deep -s -` on
  `dist/mac-arm64/Termite.app`, and launch it with its own `--user-data-dir`.
- **The .deb has an explicit `depends` list.** electron-builder's default
  omits ALSA, and the app then fails to start on a stock Ubuntu 24.04.

## Site

GitHub Pages serves `docs/` from `main`. `docs/index.html` is self-contained:
its styles and script are inline, and `docs/app.js` and `docs/styles.css` are
left over from the previous design and not loaded.

- Download links are baked to a version. `scripts/update-site-links.mjs`
  rewrites them from `package.json`, and the signed mac script runs it.
- On load, the page asks the GitHub API for the latest release and moves the
  links forward, never back.
- Read `DESIGN.md` before changing the look or the copy. The register is dry
  and technical, and two marketing rewrites were rejected.
