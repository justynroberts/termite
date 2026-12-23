// MIT License - Copyright (c) fintonlabs.com
//
// Rewrites the download links baked into docs/index.html to the version in
// package.json, so the Pages site points at real files the moment a release is
// published. Run it as part of every release:
//
//   node scripts/update-site-links.mjs
//
// The page also asks the GitHub API for the latest release on load and moves
// the links forward itself, but that is a fallback: the API is rate-limited per
// visitor IP, and a page that only works with JavaScript is a worse page.

import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const page = join(root, 'docs', 'index.html')
const before = readFileSync(page, 'utf8')

const semver = /\d+\.\d+\.\d+/
const after = before
  // https://github.com/<repo>/releases/download/v0.12.1/Termite-0.12.1-mac.dmg
  .replace(/(releases\/download\/)v\d+\.\d+\.\d+\/([^"]+)/g, (_m, prefix, file) =>
    `${prefix}v${version}/${file.replace(semver, version)}`)
  // <span class="file">Termite-0.12.1-mac.dmg</span>
  .replace(/(<span class="file">)([^<]+)(<\/span>)/g, (_m, open, file, close) =>
    `${open}${file.replace(semver, version)}${close}`)
  // the version in the wordmark
  .replace(/(id="ver">)v\d+\.\d+\.\d+/, `$1v${version}`)

if (after === before) {
  console.log(`docs/index.html already points at v${version}`)
} else {
  writeFileSync(page, after)
  console.log(`docs/index.html now points at v${version}`)
}
