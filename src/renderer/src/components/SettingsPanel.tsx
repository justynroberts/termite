import { useEffect, useRef, useState, type JSX } from 'react'
import type { AppSettings, KnownHost, UpdateCheck } from '../../../shared/types'

import { useApp } from '../state'
import { TERMINAL_FONTS, TERMINAL_THEMES } from '../themes'

/** One line of plain language per outcome; the details arrive as a native dialog. */
function describe(result: UpdateCheck): string {
  switch (result.status) {
    case 'up-to-date':
      return `Termite ${result.version} is the latest version.`
    case 'downloading':
      return `Termite ${result.version} is downloading — you'll be asked before it installs.`
    case 'available':
      return `Termite ${result.version} is available to download.`
    case 'unsupported':
      return result.message ?? 'Updates do not apply to this build.'
    default:
      return `Could not check: ${result.message ?? 'unknown error'}`
  }
}

export default function SettingsPanel(): JSX.Element {
  const { settings, saveSettings, toast } = useApp()
  const [form, setForm] = useState<AppSettings>(settings)
  const [dirty, setDirty] = useState(false)
  const appliedSettings = useRef(settings)
  const [knownHosts, setKnownHosts] = useState<KnownHost[]>([])
  const [aiTest, setAiTest] = useState<'idle' | 'testing' | 'ok' | 'error'>('idle')

  useEffect(() => {
    appliedSettings.current = settings
    if (!dirty) setForm(settings)
  }, [settings, dirty])

  useEffect(() => {
    void window.termite.ssh.listKnownHosts().then(setKnownHosts)
  }, [])

  const set = <K extends keyof AppSettings>(k: K, v: AppSettings[K]): void => {
    setForm((f) => ({ ...f, [k]: v }))
    setDirty(true)
  }

  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState<UpdateCheck | null>(null)

  // Deliberately not saved with the rest of the form: this is an action, not a
  // preference, and it has to work whether or not there are unsaved edits.
  const checkNow = async (): Promise<void> => {
    setChecking(true)
    setChecked(null)
    try {
      setChecked(await window.termite.updates.check())
    } finally {
      setChecking(false)
    }
  }

  const applyAppearance = <K extends 'theme' | 'windowEffect' | 'terminalTheme'>(
    key: K,
    value: AppSettings[K]
  ): void => {
    const next = { ...appliedSettings.current, [key]: value }
    appliedSettings.current = next
    setForm((current) => ({ ...current, [key]: value }))
    void saveSettings(next).catch(() => toast('Could not apply appearance setting', 'error'))
  }

  const save = async (): Promise<void> => {
    await saveSettings(form)
    setDirty(false)
    toast('Settings saved')
  }

  const forgetKnownHost = async (entry: KnownHost): Promise<void> => {
    if (!confirm(`Forget the saved host key for ${entry.host}?\n\nOnly continue if you have independently verified the replacement fingerprint.`)) return
    await window.termite.ssh.removeKnownHost(entry.host)
    setKnownHosts((current) => current.filter((known) => known.host !== entry.host))
    toast(`${entry.host} forgotten — reconnect to verify and trust its new key`, 'warn')
  }

  const testApiKey = async (): Promise<void> => {
    setAiTest('testing')
    try {
      await saveSettings(form)
      setDirty(false)
      const result = await window.termite.ai.test()
      setAiTest(result.ok ? 'ok' : 'error')
      toast(result.ok ? 'Claude API key connected' : `Claude connection failed: ${result.error}`, result.ok ? 'info' : 'error')
    } catch (err) {
      setAiTest('error')
      toast(`Could not save or test the key: ${err instanceof Error ? err.message : err}`, 'error')
    }
  }

  return (
    <div className="settings-page">
      <div className="settings-section">
        <h3>About</h3>
        <div className="hint" style={{ lineHeight: 1.7 }}>
          <strong style={{ color: 'var(--text-0)' }}>Termite</strong> — the AI-first SSH client.
          Click the 🐜 in the title bar for version details.
          <br />
          Written by justyn@fintonlabs.com · MIT License · Enjoy!
        </div>
      </div>

      <div className="settings-section">
        <h3>Appearance</h3>
        <div className="form-grid">
          <label>App theme</label>
          <select value={form.theme} onChange={(e) => applyAppearance('theme', e.target.value as AppSettings['theme'])}>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
          <label>Window effect</label>
          <div>
            <select
              value={form.windowEffect}
              onChange={(e) => applyAppearance('windowEffect', e.target.value as AppSettings['windowEffect'])}
            >
              <option value="mica">Mica — subtle desktop tint (Windows 11)</option>
              <option value="acrylic">Acrylic — frosted glass blur</option>
              <option value="solid">Solid — no transparency</option>
            </select>
            <div className="hint">
              Applies instantly on Windows 11. macOS always uses native vibrancy; older Windows falls
              back to solid.
            </div>
          </div>
        </div>
        <div style={{ marginTop: 14 }}>
          <div style={{ fontSize: 12, color: 'var(--text-1)', marginBottom: 8 }}>Terminal theme</div>
          <div className="theme-grid">
            {TERMINAL_THEMES.map((t) => (
              <button
                key={t.id}
                className={`theme-card ${form.terminalTheme === t.id ? 'selected' : ''}`}
                style={{ background: t.theme.background }}
                onClick={() => applyAppearance('terminalTheme', t.id)}
                title={t.name}
              >
                <span className="theme-sample" style={{ color: t.theme.foreground }}>
                  <span style={{ color: t.theme.green }}>❯</span> ls -la
                </span>
                <span className="theme-dots">
                  {[t.theme.red, t.theme.green, t.theme.yellow, t.theme.blue, t.theme.magenta, t.theme.cyan].map(
                    (c, i) => (
                      <span key={i} style={{ background: c }} />
                    )
                  )}
                </span>
                <span className="theme-name" style={{ color: t.light ? '#334155' : '#f1f5f9' }}>
                  {t.name}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="settings-section">
        <h3>Terminal</h3>
        <div className="form-grid">
          <label>Font</label>
          <select
            value={form.fontFamily}
            onChange={(e) => set('fontFamily', e.target.value)}
          >
            {TERMINAL_FONTS.map((f) => (
              <option key={f.name} value={f.stack}>
                {f.name}{f.ligatures ? '  (ligatures)' : ''}
              </option>
            ))}
            {!TERMINAL_FONTS.some((f) => f.stack === form.fontFamily) && (
              <option value={form.fontFamily}>Custom: {form.fontFamily}</option>
            )}
          </select>
          <label>Preview</label>
          <div
            className="font-preview"
            style={{ fontFamily: form.fontFamily, fontSize: form.fontSize }}
          >
            ❯ echo "0O 1lI ={'>'} !== 3.14" &amp;&amp; exit
          </div>
          <label>Font size</label>
          <input type="number" value={form.fontSize} min={9} max={24} onChange={(e) => set('fontSize', parseInt(e.target.value, 10) || 13)} />
          <label>Cursor</label>
          <select value={form.cursorStyle} onChange={(e) => set('cursorStyle', e.target.value as AppSettings['cursorStyle'])}>
            <option value="block">Block</option>
            <option value="underline">Underline</option>
            <option value="bar">Bar</option>
          </select>
          <label>Cursor blink</label>
          <div className="checkbox-row">
            <input type="checkbox" checked={form.cursorBlink} onChange={(e) => set('cursorBlink', e.target.checked)} />
          </div>
          <label>Scrollback</label>
          <input type="number" value={form.scrollback} min={1000} max={100000} step={1000} onChange={(e) => set('scrollback', parseInt(e.target.value, 10) || 10000)} />
          <label>Copy on select</label>
          <div className="checkbox-row">
            <input type="checkbox" checked={form.copyOnSelect} onChange={(e) => set('copyOnSelect', e.target.checked)} />
            <span className="hint">Selecting text copies it immediately (PuTTY style)</span>
          </div>
          <label>Local shell</label>
          <div>
            <input
              type="text"
              value={form.localShell ?? ''}
              placeholder={
                window.termite.platform === 'win32' ? 'pwsh, else Windows PowerShell' : '$SHELL, as a login shell'
              }
              spellCheck={false}
              onChange={(e) => set('localShell', e.target.value)}
            />
            <div className="hint" style={{ marginTop: 4 }}>
              For new local tabs (Ctrl+Shift+T). A name on PATH or a full path, with optional arguments.
            </div>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <h3>AI — Claude</h3>
        <div className="form-grid">
          <label>Enable AI</label>
          <div className="checkbox-row">
            <input type="checkbox" checked={form.aiEnabled} onChange={(e) => set('aiEnabled', e.target.checked)} />
            <span className="hint">AI copilot panel, natural-language commands, error explanations</span>
          </div>
          <label>API key</label>
          <div className="api-key-row">
            <input
              type="password"
              value={form.anthropicApiKey ?? ''}
              placeholder="sk-ant-api03-…"
              onChange={(e) => { set('anthropicApiKey', e.target.value); setAiTest('idle') }}
            />
            <button className="btn" onClick={() => void testApiKey()} disabled={aiTest === 'testing' || !form.anthropicApiKey}>
              {aiTest === 'testing' ? 'Testing…' : aiTest === 'ok' ? 'Connected' : 'Save & test'}
            </button>
          </div>
          <label>Model</label>
          <select value={form.aiModel} onChange={(e) => set('aiModel', e.target.value)}>
            <option value="claude-sonnet-5-6">Claude Sonnet 5.6 (recommended)</option>
            <option value="claude-opus-5-6">Claude Opus 5.6 (most capable)</option>
            <option value="claude-haiku-5-5">Claude Haiku 5.5 (fastest)</option>
          </select>
        </div>
        <div className="hint" style={{ marginTop: 8 }}>
          Your key is stored encrypted with the OS keychain and only ever sent to the Anthropic API.
          Get a key at <span className="mono select-text">console.anthropic.com</span>.
        </div>
      </div>

      <div className="settings-section">
        <h3>Behavior</h3>
        <div className="form-grid">
          <label>Confirm close</label>
          <div className="checkbox-row">
            <input type="checkbox" checked={form.confirmOnClose} onChange={(e) => set('confirmOnClose', e.target.checked)} />
            <span className="hint">Ask before closing a tab with an active connection</span>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <h3>Known hosts</h3>
        <div className="hint" style={{ marginBottom: 10 }}>
          Termite pins each server key on first connection. Forget a key only after independently
          confirming that the server was rebuilt or its SSH host key was intentionally rotated.
        </div>
        {knownHosts.length === 0 ? (
          <div className="hint">No saved host keys.</div>
        ) : (
          <div className="known-host-list">
            {knownHosts.map((entry) => (
              <div className="known-host-row" key={entry.host}>
                <div className="known-host-details">
                  <strong>{entry.host}</strong>
                  <span className="mono select-text">{entry.fingerprint}</span>
                </div>
                <button className="btn danger" onClick={() => void forgetKnownHost(entry)}>
                  Forget
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="settings-section">
        <h3>Updates</h3>
        <div className="form-grid">
          <label>Automatic</label>
          <div className="checkbox-row">
            <input type="checkbox" checked={form.autoUpdate} onChange={(e) => set('autoUpdate', e.target.checked)} />
            <span className="hint">
              Check GitHub Releases in the background and offer new versions. Never while a
              runbook or file transfer is running.
            </span>
          </div>

          <label>Check now</label>
          <div className="checkbox-row">
            <button className="btn" onClick={checkNow} disabled={checking}>
              {checking ? 'Checking…' : 'Check for updates'}
            </button>
            {checked && <span className="hint">{describe(checked)}</span>}
          </div>
        </div>
      </div>

      <button className="btn primary" onClick={save} disabled={!dirty}>
        Save settings
      </button>
    </div>
  )
}
