// Worker for the Forge panel. The panel frame has no file system and no network, so it asks this
// worker (a normal Node process) to run the Forge CLI and Git for it.

import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {
  ForgeError,
  checkEmail,
  checkProduct,
  checkSite,
  errorFrom,
  forgeList,
  forgeOutput,
  normalizeEnvironments,
  normalizeInstallations,
  parseWhoami,
  resolveForgePath,
  runForge
} from './forge.mjs'
import { findApps, gitState, readApp } from './project.mjs'

const LIST_TIMEOUT_MS = 90_000
const JOB_LOG_LINES = 400
const TOKEN_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens'

/** The single running or last finished job. Only one command that changes something at a time. */
let job = null
let jobSeq = 0

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default function activate(orca) {
  const handle = (name, run) => orca.panels.handle(name, (input) => answer(() => run(input ?? {})))

  handle('forge.context', async () => {
    const workspace = await currentWorkspace(orca)
    if (!workspace) return { workspace: null, apps: [] }
    return { workspace: { id: workspace.id, name: workspace.name }, apps: await findApps(workspace.path) }
  })

  handle('forge.git', async ({ root }) => gitState((await requireApp(orca, root)).root))

  handle('forge.account', async () => {
    try {
      const text = await forgeOutput({ ...(await cli(orca)), args: ['whoami'], timeoutMs: LIST_TIMEOUT_MS })
      return { account: parseWhoami(text) }
    } catch (error) {
      if (error.kind === 'not_logged_in' || /couldn't get your Atlassian account/i.test(error.message)) return { account: null }
      throw error
    }
  })

  handle('forge.environments', async ({ root }) => {
    const app = await requireApp(orca, root)
    return { environments: await loadEnvironments(await cli(orca), app) }
  })

  handle('forge.installations', async ({ root }) => {
    const app = await requireApp(orca, root)
    return { installations: await loadInstallations(await cli(orca), app) }
  })

  // The CLI refuses to run without a terminal until this choice is saved once.
  handle('forge.analytics', async ({ allow }) => {
    await forgeOutput({ ...(await cli(orca)), args: ['settings', 'set', 'usage-analytics', allow === true ? 'true' : 'false'], timeoutMs: LIST_TIMEOUT_MS })
    return { ok: true }
  })

  handle('forge.login', async ({ email, token }) => {
    const user = checkEmail(email)
    const secret = typeof token === 'string' ? token.trim() : ''
    if (!secret || /\s/.test(secret)) throw new ForgeError('invalid_params', 'Paste your Atlassian API token.')
    assertIdle()
    // The token goes through stdin, so it never shows up in a process list or in a log.
    await forgeOutput({ ...(await cli(orca)), args: ['login', '--email', user, '--read-token'], stdin: secret, timeoutMs: LIST_TIMEOUT_MS })
    return { ok: true }
  })

  handle('forge.logout', async () => {
    assertIdle()
    await forgeOutput({ ...(await cli(orca)), args: ['logout'], timeoutMs: LIST_TIMEOUT_MS })
    return { ok: true }
  })

  handle('forge.job', async () => ({ job: publicJob() }))

  handle('forge.cancel', async () => {
    if (job?.state === 'running') job.controller.abort()
    return { job: publicJob() }
  })

  handle('forge.deploy', async (input) => {
    const { app, options } = await target(orca, input)
    return startJob(orca, { kind: 'deploy', title: `Deploy ${app.name} to ${input.environment?.name}`, app, environment: input.environment }, async (current) => {
      const environment = await verifyTarget(options, app, input)
      await runJob(current, { ...options, args: ['deploy', '--environment', environment.name] })
      const deployed = `Deployed ${app.name} to ${environment.name}.`
      if (input.upgradeSites !== true) return { message: deployed }
      return { message: `${deployed}${await upgradeOutdated(current, options, app, environment, deployed)}` }
    })
  })

  handle('forge.install', async (input) => {
    const product = checkProduct(input.product)
    const site = checkSite(input.site, product)
    const { app, options } = await target(orca, input)
    return startJob(orca, { kind: 'install', title: `Install ${app.name} on ${site}`, app, environment: input.environment }, async (current) => {
      const environment = await verifyTarget(options, app, input)
      const output = await runJob(current, {
        ...options,
        args: ['install', '--environment', environment.name, '--site', site, '--product', product, '--confirm-scopes']
      })
      if (/already installed/i.test(output)) return { message: `${app.name} was already installed in ${product} on ${site}. Nothing changed.` }
      return { message: `Installed ${app.name} (${environment.name}) in ${product} on ${site}.` }
    })
  })

  handle('forge.upgrade', async (input) => {
    const { app, options } = await target(orca, input)
    return startJob(orca, { kind: 'upgrade', title: `Upgrade ${app.name} on ${input.installation?.site}`, app, environment: input.environment }, async (current) => {
      const environment = await verifyTarget(options, app, input)
      const installation = await verifyInstallation(options, app, input)
      if (!installation.site || !installation.product) {
        throw new ForgeError('unsupported', 'This app is installed in a unit. Upgrade it from a terminal with forge install --upgrade.')
      }
      await runJob(current, { ...options, args: upgradeArgs(environment, installation) })
      return { message: `Upgraded ${app.name} in ${installation.product} on ${installation.site}.` }
    })
  })

  handle('forge.uninstall', async (input) => {
    const { app, options } = await target(orca, input)
    return startJob(orca, { kind: 'uninstall', title: `Uninstall ${app.name} from ${input.installation?.site ?? 'a unit'}`, app, environment: input.environment }, async (current) => {
      const environment = await verifyTarget(options, app, input)
      const installation = await verifyInstallation(options, app, input)
      await runJob(current, { ...options, args: ['uninstall', '--installation-id', installation.id, '--environment', environment.name] })
      // `forge uninstall` can exit with 0 after a failure, so check that it is really gone.
      const left = await loadInstallations({ ...options, signal: current.controller.signal }, app)
      if (left.some((item) => item.id === installation.id)) {
        throw new ForgeError('forge_failed', 'Forge did not remove the installation. The log shows why.')
      }
      return { message: `Uninstalled ${app.name} from ${installation.site ?? installation.unit}.` }
    })
  })

  handle('forge.open', async ({ what, root, site }) => {
    if (what === 'tokens') openUrl(TOKEN_URL)
    else if (what === 'site') openUrl(`https://${checkSite(site, /^bitbucket\.org\//i.test(site) ? 'Bitbucket' : 'Jira')}`)
    else if (what === 'console') openUrl(`https://developer.atlassian.com/console/myapps/${(await requireApp(orca, root)).appUuid}`)
    else throw new ForgeError('invalid_params', 'Unknown page.')
    return { ok: true }
  })
}

export async function deactivate() {
  if (job?.state === 'running') job.controller.abort()
}

// ----- Upgrades -----------------------------------------------------------------------------

function upgradeArgs(environment, { site, product }) {
  return ['install', '--upgrade', '--environment', environment.name, '--site', site, '--product', product, '--confirm-scopes']
}

/**
 * Upgrades every outdated site of the environment that was just deployed. One failing site does
 * not stop the others, but the job then fails and names it.
 *
 * @returns {Promise<string>} text to add to the result message
 */
async function upgradeOutdated(current, options, app, environment, deployed) {
  const { signal } = current.controller
  pushLog(current, 'Looking for outdated sites…')
  let outdated
  try {
    const list = await loadInstallations({ ...options, signal }, app)
    outdated = list.filter((item) => item.environment === environment.name && !item.upToDate)
  } catch (error) {
    if (error.kind === 'cancelled') throw error
    throw new ForgeError('upgrade_failed', `${deployed} The installed sites could not be checked: ${error.message}`)
  }
  const upgraded = []
  const failed = []
  for (const item of outdated) {
    const place = `${item.product ?? 'app'} on ${item.site ?? `unit ${item.unit}`}`
    if (!item.site || !item.product) {
      failed.push(`${place}: upgrade it from a terminal with forge install --upgrade.`)
      continue
    }
    pushLog(current, `Upgrading ${place}…`)
    try {
      await runJob(current, { ...options, args: upgradeArgs(environment, item) })
      upgraded.push(place)
    } catch (error) {
      if (error.kind === 'cancelled') throw error
      failed.push(`${place}: ${error.message}`)
    }
  }
  const done = upgraded.length ? ` Upgraded ${upgraded.join(', ')}.` : ''
  if (failed.length) throw new ForgeError('upgrade_failed', `${deployed}${done} Not upgraded:\n${failed.join('\n')}`)
  return done || ' No site needed an upgrade.'
}

// ----- Target checks ------------------------------------------------------------------------

/** The app a request is for. The panel must name the app id it showed. */
async function target(orca, { root, appId, environment }) {
  assertIdle()
  const app = await requireApp(orca, root)
  if (app.appId !== appId) {
    throw new ForgeError('target_changed', 'The app id in manifest.yml changed since the panel loaded. Nothing was run. Refresh and check the target.')
  }
  if (!environment?.id || !environment?.name) throw new ForgeError('invalid_params', 'Pick the environment first.')
  return { app, options: await cli(orca, app.root) }
}

/**
 * Makes sure a command goes to the environment the panel shows. Right before the command runs,
 * the manifest and the app's environments are read again, and the name must still belong to the
 * same environment id and type. This also matters because `forge deploy --non-interactive`
 * silently creates an environment that does not exist.
 */
export async function verifyTarget(options, app, { environment, appId }) {
  const environments = await loadEnvironments(options, app)
  const now = await readApp(app.root)
  if (now?.appId !== appId) {
    throw new ForgeError('target_changed', 'The app id in manifest.yml changed. Nothing was run.')
  }
  const found = environments.find((item) => item.name === environment.name)
  if (!found || found.id !== environment.id || found.type !== environment.type) {
    throw new ForgeError('target_changed', `The environment ${environment.name} changed or no longer exists. Nothing was run. Refresh and pick the target again.`)
  }
  return found
}

/** The installation as the CLI reports it now; it must match what the panel showed. */
async function verifyInstallation(options, app, { installation, environment }) {
  const list = await loadInstallations(options, app)
  const found = list.find((item) => item.id === installation?.id)
  if (!found || found.environment !== environment.name || found.site !== installation.site || found.product !== installation.product) {
    throw new ForgeError('target_changed', 'This installation changed or no longer exists. Nothing was run. Refresh the list.')
  }
  return found
}

async function loadEnvironments(options, app) {
  return normalizeEnvironments(await forgeList({ timeoutMs: LIST_TIMEOUT_MS, ...options, cwd: app.root, args: ['environments', 'list'] }))
}

async function loadInstallations(options, app) {
  return normalizeInstallations(await forgeList({ timeoutMs: LIST_TIMEOUT_MS, ...options, cwd: app.root, args: ['install', 'list'] }))
}

// ----- Jobs ---------------------------------------------------------------------------------

function assertIdle() {
  if (job?.state === 'running') throw new ForgeError('busy', `Wait for "${job.title}" to finish, or cancel it.`)
}

function startJob(orca, { app, environment, ...meta }, run) {
  assertIdle()
  const current = {
    id: `job-${Date.now()}-${++jobSeq}`,
    ...meta,
    appId: app.appId,
    root: app.root,
    environment: { name: environment.name, type: environment.type },
    state: 'running',
    startedAt: Date.now(),
    endedAt: null,
    log: [],
    result: null,
    error: null,
    controller: new AbortController()
  }
  job = current
  const post = throttle(() => orca.panels.post('forge.job', { job: publicJob(current) }), 300)
  current.notify = post
  pushLog(current, 'Checking the target…')
  run(current)
    .then(
      (result) => {
        current.state = 'succeeded'
        current.result = result
      },
      (error) => {
        const cancelled = error?.kind === 'cancelled'
        current.state = cancelled ? 'cancelled' : 'failed'
        current.error = {
          kind: error?.kind ?? 'failed',
          message: cancelled
            ? 'Cancelled. If Forge had already sent the request, Atlassian may still finish it. Refresh to see the result.'
            : String(error?.message ?? error)
        }
      }
    )
    .finally(() => {
      current.endedAt = Date.now()
      post.flush()
      if (current.state === 'cancelled') return
      const body = current.result?.message ?? current.error?.message ?? ''
      orca.host.call('notifications.show', { title: `${current.title}: ${current.state}`, body: body.slice(0, 300) }).catch(() => {})
    })
  return { job: publicJob(current) }
}

async function runJob(current, options) {
  if (current.controller.signal.aborted) throw new ForgeError('cancelled', 'Cancelled.')
  const result = await runForge({ ...options, signal: current.controller.signal, onLine: (line) => pushLog(current, line) })
  if (result.code !== 0) throw errorFrom(result)
  return result.stdout
}

function pushLog(current, line) {
  current.log.push(line)
  if (current.log.length > JOB_LOG_LINES) current.log.splice(0, current.log.length - JOB_LOG_LINES)
  current.notify()
}

function publicJob(current = job) {
  if (!current) return null
  const { controller, notify, ...rest } = current
  return { ...rest, log: [...rest.log] }
}

function throttle(fn, ms) {
  let timer = null
  let pending = false
  const wrapped = () => {
    if (timer) {
      pending = true
      return
    }
    fn()
    timer = setTimeout(() => {
      timer = null
      if (pending) {
        pending = false
        wrapped()
      }
    }, ms)
  }
  wrapped.flush = () => {
    clearTimeout(timer)
    timer = null
    pending = false
    fn()
  }
  return wrapped
}

// ----- Workspace and settings ---------------------------------------------------------------

async function cli(orca, cwd = os.homedir()) {
  const reply = await orca.host.call('settings.get', {}).catch(() => null)
  return { forgePath: resolveForgePath(reply?.settings?.forgePath), cwd }
}

/** The app in `root`, which must be inside the focused workspace. */
async function requireApp(orca, root) {
  const workspace = await currentWorkspace(orca)
  if (!workspace) throw new ForgeError('no_workspace', 'No local workspace is focused.')
  const relative = typeof root === 'string' ? path.relative(workspace.path, root) : '..'
  if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) {
    throw new ForgeError('target_changed', 'The focused workspace changed. Check the target and try again.')
  }
  const app = await readApp(root)
  if (!app) throw new ForgeError('no_app', 'There is no manifest.yml with a Forge app id in this folder any more.')
  return app
}

async function currentWorkspace(orca) {
  const context = await orca.host.call('workspace.readContext', {}).catch(() => null)
  if (!context?.workspaceId) return null
  const listed = await orca.host.call('workspace.list', {}).catch(() => null)
  const row = listed?.workspaces?.find((item) => item.id === context.workspaceId)
  if (!row || !isLocalWorkspace(row)) return null
  return { id: row.id, path: row.path, name: context.displayName ?? row.name }
}

function isLocalWorkspace(row) {
  if (row.hostId && row.hostId !== 'local') return false
  const p = String(row.path ?? '').toLowerCase()
  return Boolean(p) && !/^(\\\\|\/\/)wsl(\.localhost|\$)[\\/]/.test(p)
}

/** Opens a web page in the default browser. Only called with URLs built in this file. */
function openUrl(url) {
  const [command, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]]
  const child = spawn(command, args, { stdio: 'ignore', detached: true })
  child.on('error', () => {})
  child.unref()
}

async function answer(run) {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return { ok: false, error: { kind: error instanceof ForgeError ? error.kind : 'failed', message: String(error?.message ?? error) } }
  }
}
