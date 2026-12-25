// Forge apps on disk: where they are, what their manifest says and which files Git reports as
// changed.

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

const SKIP_NAMES = new Set(['node_modules', 'dist', 'build', 'out', 'coverage'])
const MAX_DEPTH = 3
const MAX_DIRS = 2000
const APP_ID = /^\s+id:\s*['"]?(ari:cloud:ecosystem::app\/([0-9a-fA-F-]+))['"]?\s*(?:#.*)?$/m

export function toPosix(p) {
  return p.split(path.sep).join('/')
}

/** App id from the text of a manifest.yml, or null when it is not a registered Forge app. */
export function appIdFromManifest(text) {
  const match = APP_ID.exec(text)
  return match ? { ari: match[1], uuid: match[2] } : null
}

/** Reads the Forge app in `dir`, or returns null. */
export async function readApp(dir) {
  let manifest
  try {
    manifest = await fs.readFile(path.join(dir, 'manifest.yml'), 'utf8')
  } catch {
    return null
  }
  const id = appIdFromManifest(manifest)
  if (!id) return null
  let name = null
  try {
    name = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).name
  } catch {
    // Fall back to the folder name.
  }
  return { root: dir, name: typeof name === 'string' && name ? name : path.basename(dir), appId: id.ari, appUuid: id.uuid }
}

/** Forge apps in the workspace: at its root or up to three folders down (monorepos). */
export async function findApps(start) {
  const apps = []
  let level = [start]
  let visited = 0
  for (let depth = 0; depth <= MAX_DEPTH && level.length; depth++) {
    const next = []
    for (const dir of level) {
      if (++visited > MAX_DIRS) return apps
      const app = await readApp(dir)
      if (app) {
        apps.push({ ...app, dir: toPosix(path.relative(start, dir)) || '.' })
        continue // Apps are not nested.
      }
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_NAMES.has(entry.name)) continue
        next.push(path.join(dir, entry.name))
      }
    }
    level = next.sort()
  }
  return apps
}

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(stdout)
    )
  })
}

/** Parses `git status --porcelain=v1 -z`. */
export function parsePorcelain(output) {
  const parts = String(output).split('\0')
  const files = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    if (x === 'R' || x === 'C') i++ // The next part is the old path.
    let status = 'modified'
    if (x === '?') status = 'untracked'
    else if (x === 'D' || y === 'D') status = 'deleted'
    else if (x === 'R' || x === 'C') status = 'renamed'
    else if (x === 'A') status = 'added'
    files.push({ path: entry.slice(3), status })
  }
  return files
}

/** Branch and uncommitted files of the app folder, with paths relative to it. */
export async function gitState(root) {
  try {
    const prefix = (await git(root, ['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '')
    const [branch, status] = await Promise.all([
      git(root, ['branch', '--show-current']),
      git(root, ['-c', 'core.quotepath=off', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'])
    ])
    const files = parsePorcelain(status)
      .filter((file) => file.path.startsWith(prefix))
      .map((file) => ({ ...file, path: file.path.slice(prefix.length) }))
      .sort((a, b) => a.path.localeCompare(b.path))
    return { git: true, branch: branch.trim() || null, files }
  } catch {
    return { git: false, branch: null, files: [] }
  }
}
