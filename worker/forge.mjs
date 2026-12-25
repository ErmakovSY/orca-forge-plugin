// Thin wrapper around the Forge CLI (`forge`): finds it, runs it without prompts and reads its
// output. The CLI prints JSON for lists and plain text for everything else.

import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export class ForgeError extends Error {
  /**
   * @param {string} kind machine-readable reason, such as `forge_missing` or `not_logged_in`
   * @param {string} message text shown to the person
   */
  constructor(kind, message) {
    super(message)
    this.kind = kind
  }
}

const isWindows = process.platform === 'win32'
const MISSING_MESSAGE =
  'Forge CLI was not found. Install it with "npm install -g @forge/cli", or set its full path in Settings → Plugins → Forge.'

// ----- Finding the CLI ----------------------------------------------------------------------

function listDirs(parent) {
  try {
    return fs.readdirSync(parent).map((name) => path.join(parent, name))
  } catch {
    return []
  }
}

function newestFirst(a, b) {
  return path.basename(b).localeCompare(path.basename(a), undefined, { numeric: true })
}

/**
 * Folders where `npm install -g` puts `forge`. A desktop app often starts without the shell's
 * PATH, so version managers such as nvm need to be looked up here.
 */
export function extraPathDirs(platform = process.platform, env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir()
  if (platform === 'win32') {
    return [
      env.APPDATA && path.win32.join(env.APPDATA, 'npm'),
      env.ProgramFiles && path.win32.join(env.ProgramFiles, 'nodejs'),
      env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Volta', 'bin')
    ].filter(Boolean)
  }
  const nvm = listDirs(path.join(env.NVM_DIR || path.join(home, '.nvm'), 'versions', 'node')).sort(newestFirst)
  const fnm = [path.join(home, '.local', 'share', 'fnm'), path.join(home, 'Library', 'Application Support', 'fnm')]
    .flatMap((dir) => listDirs(path.join(dir, 'node-versions')).sort(newestFirst))
    .map((dir) => path.join(dir, 'installation'))
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    ...[...nvm, ...fnm].map((dir) => path.join(dir, 'bin'))
  ]
}

function searchDirs(env = process.env) {
  const current = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)
  return [...new Set([...current, ...extraPathDirs()])]
}

/** Full path of the `forge` executable, from the setting or from PATH and the usual folders. */
export function resolveForgePath(setting) {
  const value = typeof setting === 'string' ? setting.trim() : ''
  if (value) {
    if (!path.isAbsolute(value)) {
      throw new ForgeError('invalid_setting', 'The Forge CLI path setting must be an absolute path.')
    }
    if (!fs.existsSync(value)) {
      throw new ForgeError('forge_missing', `The Forge CLI path setting points to ${value}, which does not exist.`)
    }
    return value
  }
  for (const dir of searchDirs()) {
    const candidate = path.join(dir, isWindows ? 'forge.cmd' : 'forge')
    if (fs.existsSync(candidate)) return candidate
  }
  throw new ForgeError('forge_missing', MISSING_MESSAGE)
}

/**
 * Environment for every call. The folder of `forge` goes first on PATH, because the script
 * starts with `env node` and must get the Node version it was installed with.
 */
export function forgeEnv(forgePath, env = process.env) {
  const { Path, ...rest } = env
  return {
    ...rest,
    PATH: [...new Set([path.dirname(forgePath), ...searchDirs(env)])].join(path.delimiter),
    FORGE_DISABLE_SEASONAL_EFFECTS: 'true',
    FORCE_COLOR: '0',
    NO_COLOR: '1'
  }
}

// ----- Running ------------------------------------------------------------------------------

/** Quotes one argument for cmd.exe. */
export function quoteForCmd(arg) {
  if (/["%^&|<>!\r\n]/.test(arg)) {
    throw new ForgeError('invalid_params', `Unsupported character in "${arg}".`)
  }
  return /[\s,;=()]/.test(arg) || arg === '' ? `"${arg}"` : arg
}

/**
 * Runs `forge <args> --non-interactive` and resolves with `{ code, stdout, stderr }`. With that
 * flag the CLI fails instead of waiting for an answer nobody can give.
 *
 * @param {object} options
 * @param {string} options.forgePath
 * @param {string[]} options.args
 * @param {string} options.cwd app folder (holds manifest.yml)
 * @param {string} [options.stdin] text piped to the CLI; used for the API token only
 * @param {AbortSignal} [options.signal]
 * @param {(line: string) => void} [options.onLine] output lines as they arrive
 * @param {number} [options.timeoutMs]
 */
export function runForge({ forgePath, args, cwd, stdin, signal, onLine, timeoutMs = 0 }) {
  const fullArgs = [...args, '--non-interactive']
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ForgeError('cancelled', 'Cancelled.'))
      return
    }
    const options = { cwd, env: forgeEnv(forgePath), stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true }
    // Own process group, so that cancelling also stops the bundler processes forge starts.
    const child = isWindows
      ? spawn([forgePath, ...fullArgs].map(quoteForCmd).join(' '), { ...options, shell: true })
      : spawn(forgePath, fullArgs, { ...options, detached: true })

    const output = { stdout: '', stderr: '' }
    let timer
    let settled = false
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const stop = (error) => {
      killTree(child)
      finish(() => reject(error))
    }
    const onAbort = () => stop(new ForgeError('cancelled', 'Cancelled.'))
    signal?.addEventListener('abort', onAbort)
    if (timeoutMs > 0) {
      timer = setTimeout(() => stop(new ForgeError('timeout', `forge ${args.slice(0, 2).join(' ')} did not finish in time.`)), timeoutMs)
    }

    const partial = { stdout: '', stderr: '' }
    const emit = (line) => {
      const clean = cleanLine(line)
      if (clean && onLine) onLine(clean)
    }
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8')
      child[name].on('data', (chunk) => {
        output[name] += chunk
        const lines = (partial[name] + chunk).split(/\r?\n/)
        partial[name] = lines.pop() ?? ''
        lines.forEach(emit)
      })
    }
    child.on('error', (error) => {
      finish(() => reject(error.code === 'ENOENT' ? new ForgeError('forge_missing', MISSING_MESSAGE) : error))
    })
    child.on('close', (code) => {
      emit(partial.stdout)
      emit(partial.stderr)
      finish(() => resolve({ code, ...output }))
    })
    if (stdin !== undefined) {
      child.stdin.on('error', () => {}) // The CLI may exit before it reads the token.
      child.stdin.end(stdin)
    }
  })
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null) return
  if (isWindows) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {})
    return
  }
  const kill = (signal) => {
    try {
      process.kill(-child.pid, signal)
    } catch {
      // Already gone.
    }
  }
  kill('SIGTERM')
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) kill('SIGKILL')
  }, 3000).unref()
}

export function stripAnsi(text) {
  // Colors, cursor moves and OSC 8 links.
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
}

function cleanLine(line) {
  const text = stripAnsi(line).split('\r').pop().trimEnd()
  return /^Rerunning the command with --verbose/.test(text) ? '' : text
}

/** Runs a command and returns its output, or throws the CLI's own error. */
export async function forgeOutput(options) {
  const result = await runForge(options)
  if (result.code !== 0) throw errorFrom(result)
  return stripAnsi(result.stdout)
}

/** Runs a `--json` command and returns the list it prints. */
export async function forgeList(options) {
  const text = await forgeOutput({ ...options, args: [...options.args, '--json'] })
  const list = parseJsonList(text)
  if (!list) throw new ForgeError('bad_output', `Could not read the output of forge ${options.args.join(' ')}.`)
  return list
}

/** The JSON array in the CLI's output, which may have notices around it. */
export function parseJsonList(text) {
  const lines = String(text).split(/\r?\n/)
  const start = lines.findIndex((line) => /^\[/.test(line))
  if (start < 0) return null
  for (let end = lines.length; end > start; end--) {
    if (!/\]\s*$/.test(lines[end - 1])) continue
    try {
      const value = JSON.parse(lines.slice(start, end).join('\n'))
      if (Array.isArray(value)) return value
    } catch {
      // Try a shorter range.
    }
  }
  return null
}

/** Error codes the panel reacts to. The CLI prints them as `Error: [CODE] message`. */
const KINDS = {
  NOT_LOGGED_IN: 'not_logged_in',
  BACKEND_AUTHENTICATION_ERROR: 'not_logged_in',
  APP_NOT_FOUND: 'app_not_found',
  DEPLOY_APPROVAL_REQUIRED: 'approval_required',
  LINT_FAILED: 'lint_failed'
}

export function errorFrom({ code, stdout, stderr }) {
  const text = stripAnsi(stderr).trim()
  const match = /(?:^|\n)Error: (?:\[([A-Z_]+)\] )?([\s\S]*)$/.exec(text)
  if (!match) {
    const tail = (text || stripAnsi(stdout).trim()).split(/\r?\n/).slice(-3).join('\n')
    return new ForgeError('forge_failed', tail || `forge exited with code ${code}.`)
  }
  const [, errorCode, message] = match
  if (errorCode === 'MISSING_INPUT' && /usage-analytics/.test(message)) {
    return new ForgeError('analytics_choice', 'Forge CLI needs to know whether it may send usage analytics to Atlassian.')
  }
  return new ForgeError(KINDS[errorCode] ?? 'forge_failed', message.trim())
}

// ----- Shaping output -----------------------------------------------------------------------

/** @returns {{ name: string; email: string; accountId: string | null } | null} */
export function parseWhoami(text) {
  const match = /Logged in as (.*) \(([^()\s]+@[^()\s]+)\)/.exec(text)
  if (!match) return null
  return { name: match[1], email: match[2], accountId: /Account ID: (\S+)/.exec(text)?.[1] ?? null }
}

const TYPES = { PRODUCTION: 'production', STAGING: 'staging', DEVELOPMENT: 'development' }
const TYPE_ORDER = ['development', 'staging', 'production']

/** Environments of the app; the built-in development one first, production last. */
export function normalizeEnvironments(list) {
  return list
    .filter((env) => env?.id && env?.name)
    .map((env) => ({
      id: String(env.id),
      name: String(env.name),
      // Treat an unknown type as production, so that it gets the strictest confirmation.
      type: TYPES[env.type] ?? 'production',
      updatedAt: Date.parse(env.lastDeployedAt) > 0 ? env.lastDeployedAt : null
    }))
    .sort((a, b) => {
      if (a.type !== b.type) return TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type)
      if ((a.name === 'development') !== (b.name === 'development')) return a.name === 'development' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
}

/** Where the app is installed. Apps installed in a unit have no single site. */
export function normalizeInstallations(list) {
  return list
    .filter((item) => item?.id)
    .map((item) => ({
      id: String(item.id),
      environment: String(item.environment ?? ''),
      site: item.site ?? null,
      unit: item.unit ?? null,
      connections: (item.connectedTo ?? []).map((c) => `${c.site} (${c.context})`),
      // Cross-product apps list every product; the first one is what `--product` takes.
      product: item.product ? String(item.product).split(',')[0].trim() : null,
      products: item.product ?? null,
      version: /^\d+/.exec(item.majorVersion ?? '')?.[0] ?? null,
      status: item.status ?? 'Unknown',
      upToDate: item.status === 'Up-to-date'
    }))
    .sort((a, b) => (a.site ?? a.unit ?? '').localeCompare(b.site ?? b.unit ?? '') || (a.product ?? '').localeCompare(b.product ?? ''))
}

// ----- Input checks -------------------------------------------------------------------------

/** Products `forge install --product` accepts. */
export const PRODUCTS = ['Jira', 'Confluence', 'Compass', 'Bitbucket', 'Teamwork Graph']

export function checkProduct(value) {
  if (!PRODUCTS.includes(value)) throw new ForgeError('invalid_params', 'Choose the Atlassian app to install into.')
  return value
}

/** Host of a site such as `example.atlassian.net`, or `bitbucket.org/<workspace>`. */
export function checkSite(value, product) {
  const text = String(value ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (product === 'Bitbucket') {
    const workspace = text.replace(/^bitbucket\.org\//i, '')
    if (!/^[A-Za-z0-9_-]+$/.test(workspace)) {
      throw new ForgeError('invalid_params', 'Enter the workspace as bitbucket.org/my-workspace.')
    }
    return `bitbucket.org/${workspace}`
  }
  const host = text.split('/')[0].toLowerCase()
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
    throw new ForgeError('invalid_params', 'Enter the site as example.atlassian.net.')
  }
  return host
}

export function checkEmail(value) {
  const text = String(value ?? '').trim()
  if (!/^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+$/.test(text) || text.startsWith('-')) {
    throw new ForgeError('invalid_params', 'Enter the email of your Atlassian account.')
  }
  return text
}
