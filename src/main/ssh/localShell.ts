// MIT License - Copyright (c) fintonlabs.com
import { app } from 'electron'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { basename, delimiter, join } from 'path'

/** Shells that take `-l`. Anything else the user names is started as given. */
const LOGIN_CAPABLE = new Set(['bash', 'zsh', 'fish', 'sh', 'ksh', 'dash', 'tcsh', 'csh', 'nu'])

export interface LocalShellSpec {
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
}

function onPath(exe: string): string | undefined {
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, exe)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Splits the Settings value into a program and its arguments. Double quotes
 * group a path with spaces in it ("C:\Program Files\Git\bin\bash.exe" -l);
 * nothing more elaborate is supported, and nothing goes through a shell.
 */
function parseCommand(value: string): string[] {
  const parts: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(value))) parts.push(m[1] ?? m[2])
  return parts
}

function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    const pwsh = onPath('pwsh.exe')
    if (pwsh) return { file: pwsh, args: ['-NoLogo'] }
    const root = process.env['SystemRoot'] ?? 'C:\\Windows'
    return { file: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo'] }
  }
  // $SHELL is the user's login shell even when the app was started from Finder
  // or a desktop launcher, which pass a near-empty environment otherwise.
  const candidates = [process.env['SHELL'], process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash', '/bin/sh']
  const file = candidates.find((c): c is string => !!c && existsSync(c)) ?? '/bin/sh'
  return { file, args: ['-l'] }
}

/**
 * The environment a local shell starts with: Termite's own, minus the variables
 * Electron sets for itself (an inherited ELECTRON_RUN_AS_NODE turns any Electron
 * app launched from that shell into plain Node), plus what terminal programs
 * look for to decide on colour and Unicode.
 */
function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.startsWith('ELECTRON_') || key === 'NODE_OPTIONS' || key === 'CHROME_DESKTOP') continue
    env[key] = value
  }
  env['TERM'] = 'xterm-256color'
  env['COLORTERM'] = 'truecolor'
  env['TERM_PROGRAM'] = 'Termite'
  env['TERM_PROGRAM_VERSION'] = app.getVersion()
  // Started from Finder there is no LANG, and zsh then treats every multibyte
  // character as several, which breaks prompts and line editing.
  if (process.platform !== 'win32' && !env['LANG'] && !env['LC_ALL'] && !env['LC_CTYPE']) {
    env['LANG'] = 'en_US.UTF-8'
  }
  return env
}

export function resolveLocalShell(configured: string | undefined): LocalShellSpec {
  let file: string
  let args: string[]
  const custom = configured?.trim() ? parseCommand(configured.trim()) : []
  if (custom.length) {
    file = custom[0]
    args = custom.slice(1)
    if (!args.length && process.platform !== 'win32' && LOGIN_CAPABLE.has(basename(file))) args = ['-l']
    // a bare name ("fish", "pwsh") is looked up on PATH; a path is used as given
    if (!/[\\/]/.test(file)) {
      const found = onPath(process.platform === 'win32' && !/\.\w+$/.test(file) ? `${file}.exe` : file)
      if (!found) throw new Error(`Local shell "${file}" was not found on PATH`)
      file = found
    } else if (!existsSync(file)) {
      throw new Error(`Local shell "${file}" does not exist`)
    }
  } else {
    ;({ file, args } = defaultShell())
  }
  return { file, args, cwd: homedir(), env: shellEnv() }
}
