// MIT License - Copyright (c) fintonlabs.com
//
// Puts @lydell/node-pty's per-platform prebuild packages into node_modules for
// the targets being packaged, which npm will not do on its own: it installs only
// the package for the machine it runs on. A universal macOS build needs both
// darwin-x64 and darwin-arm64, and a Linux build made on a Mac needs the linux
// ones.
//
//   node scripts/fetch-pty-prebuilds.mjs darwin-x64 darwin-arm64
//
// Each tarball is checked against the integrity hash recorded in
// package-lock.json before it is unpacked, so a build can only ever contain the
// exact bytes the lockfile names. Packages already present at the locked
// version are left alone.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
const targets = process.argv.slice(2)
if (!targets.length) {
  console.error('usage: fetch-pty-prebuilds.mjs <platform-arch>...')
  process.exit(2)
}

for (const target of targets) {
  const name = `@lydell/node-pty-${target}`
  const entry = lock.packages?.[`node_modules/${name}`]
  if (!entry?.resolved || !entry?.integrity) {
    console.error(`${name} is not in package-lock.json — run npm install`)
    process.exit(1)
  }
  const dest = join(root, 'node_modules', name)
  const installed = join(dest, 'package.json')
  if (existsSync(installed) && JSON.parse(readFileSync(installed, 'utf8')).version === entry.version) {
    console.log(`${name}@${entry.version} already present`)
    continue
  }

  const res = await fetch(entry.resolved)
  if (!res.ok) throw new Error(`${name}: ${res.status} from ${entry.resolved}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  const [algo, expected] = entry.integrity.split('-')
  const actual = createHash(algo).update(bytes).digest('base64')
  if (actual !== expected) throw new Error(`${name}: integrity mismatch, refusing to unpack`)

  const work = mkdtempSync(join(tmpdir(), 'pty-'))
  try {
    const tgz = join(work, 'pkg.tgz')
    writeFileSync(tgz, bytes)
    rmSync(dest, { recursive: true, force: true })
    mkdirSync(dest, { recursive: true })
    // npm tarballs keep everything under package/
    execFileSync('tar', ['-xzf', tgz, '-C', dest, '--strip-components=1'])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  console.log(`${name}@${entry.version} unpacked (${entry.integrity.slice(0, 20)}…)`)
}
