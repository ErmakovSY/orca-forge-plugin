import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import activate from '../worker/main.mjs'

const fakeForge = fileURLToPath(new URL('./fixtures/fake-forge.mjs', import.meta.url))
const APP = 'ari:cloud:ecosystem::app/11111111-1111-1111-1111-111111111111'
const DEV = { id: 'e1', name: 'development', type: 'development' }
const PROD = { id: 'e3', name: 'production', type: 'production' }
const OUTDATED = { id: 'i2', site: 'my.atlassian.net', product: 'Confluence' }

let seq = 0

function setup(overrides = {}) {
  const id = `ws${++seq}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-worker-'))
  fs.writeFileSync(path.join(root, 'manifest.yml'), `app:\n  id: ${APP}\n`)
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-state-')), 'state.json')
  const date = '2026-12-20T10:00:00.000Z'
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      calls: [],
      analytics: false,
      user: 'me@example.com',
      environments: [
        { id: 'e3', type: 'PRODUCTION', name: 'production', lastDeployedAt: date },
        { id: 'e1', type: 'DEVELOPMENT', name: 'development', lastDeployedAt: date }
      ],
      installations: [
        { id: 'i1', environment: 'development', site: 'my.atlassian.net', product: 'Jira', majorVersion: '2 (Latest)', appVersion: '2', status: 'Up-to-date' },
        { id: 'i2', environment: 'production', site: 'my.atlassian.net', product: 'Confluence, Jira', majorVersion: '2 (Out-of-date)', appVersion: '3', status: 'Outdated permissions' }
      ],
      ...overrides
    })
  )
  process.env.FAKE_FORGE_STATE = stateFile
  const handlers = new Map()
  const posts = []
  const notifications = []
  activate({
    panels: { handle: (name, fn) => handlers.set(name, fn), post: (name, data) => posts.push({ name, data }) },
    host: {
      call: async (method, params) => {
        if (method === 'workspace.readContext') return { workspaceId: id, displayName: 'demo' }
        if (method === 'workspace.list') return { workspaces: [{ id, name: 'demo', path: root, hostId: 'local' }] }
        if (method === 'settings.get') return { settings: { forgePath: fakeForge } }
        if (method === 'notifications.show') notifications.push(params)
        return {}
      }
    }
  })
  const call = async (name, input = {}) => {
    const reply = await handlers.get(name)(input, {})
    if (reply.ok) return reply.value
    throw Object.assign(new Error(reply.error.message), { kind: reply.error.kind })
  }
  const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const update = (change) => fs.writeFileSync(stateFile, JSON.stringify({ ...read(), ...change }))
  /** Calls other than the read-only lists. */
  const changes = () => read().calls.filter(({ args }) => args[1] !== 'list' && args[0] !== 'whoami').map(({ args }) => args)
  const run = async (name, input = {}) => {
    await call(name, { root, appId: APP, environment: DEV, ...input })
    return waitJob()
  }
  const waitJob = async (until = (job) => job.state !== 'running') => {
    for (let i = 0; i < 400; i++) {
      const { job } = await call('forge.job')
      if (until(job)) return job
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('job did not reach the expected state')
  }
  return { root, call, run, waitJob, read, update, changes, posts, notifications }
}

test('finds the app and reads the account, environments and installations', async () => {
  const { root, call } = setup()
  const { apps } = await call('forge.context')
  assert.equal(apps[0].appId, APP)
  assert.deepEqual((await call('forge.account')).account, { name: 'Test User', email: 'me@example.com', accountId: 'acc-1' })
  const { environments } = await call('forge.environments', { root })
  assert.deepEqual(environments.map((e) => [e.name, e.type]), [['development', 'development'], ['production', 'production']])
  const { installations } = await call('forge.installations', { root })
  assert.deepEqual(installations.map((i) => [i.product, i.version, i.upToDate]), [['Confluence', '2', false], ['Jira', '2', true]])
})

test('deploys to the named environment, after checking it', async () => {
  const { root, run, read, changes, notifications } = setup()
  const job = await run('forge.deploy')
  assert.equal(job.state, 'succeeded', job.error?.message)
  assert.deepEqual(changes(), [['deploy', '--environment', 'development', '--non-interactive']])
  const calls = read().calls
  assert.deepEqual(calls[0].args.slice(0, 2), ['environments', 'list'])
  assert.equal(fs.realpathSync(calls[1].cwd), fs.realpathSync(root))
  assert.ok(job.log.includes('✔ Deployed'))
  assert.equal(notifications.length, 1)
})

test('runs nothing when the target is not what the panel showed', async () => {
  const { root, run, call, changes, update } = setup()
  const renamed = await run('forge.deploy', { environment: { ...DEV, name: 'gone' } })
  assert.equal(renamed.error.kind, 'target_changed')
  const swapped = await run('forge.deploy', { environment: { ...PROD, type: 'development' } })
  assert.equal(swapped.error.kind, 'target_changed')
  await assert.rejects(call('forge.deploy', { root, appId: 'ari:cloud:ecosystem::app/2', environment: DEV }), { kind: 'target_changed' })
  await assert.rejects(call('forge.deploy', { root: os.tmpdir(), appId: APP, environment: DEV }), { kind: 'target_changed' })
  update({ installations: [] })
  const missing = await run('forge.uninstall', { environment: PROD, installation: OUTDATED })
  assert.equal(missing.error.kind, 'target_changed')
  assert.deepEqual(changes(), [])
})

test('installs on a site', async () => {
  const { run, call, root, changes, update } = setup()
  const job = await run('forge.install', { site: 'https://New.atlassian.net/', product: 'Jira' })
  assert.equal(job.state, 'succeeded', job.error?.message)
  assert.deepEqual(changes(), [['install', '--environment', 'development', '--site', 'new.atlassian.net', '--product', 'Jira', '--confirm-scopes', '--non-interactive']])
  update({ alreadyInstalled: true })
  assert.match((await run('forge.install', { site: 'x.atlassian.net', product: 'Jira' })).result.message, /already installed/)
  await assert.rejects(call('forge.install', { root, appId: APP, environment: DEV, site: '--upgrade', product: 'Jira' }), { kind: 'invalid_params' })
  await assert.rejects(call('forge.install', { root, appId: APP, environment: DEV, site: 'x.atlassian.net', product: 'Nope' }), { kind: 'invalid_params' })
})

test('upgrades and uninstalls the installation the panel showed', async () => {
  const { run, changes, update } = setup()
  const input = { environment: PROD, installation: OUTDATED }
  assert.equal((await run('forge.upgrade', input)).state, 'succeeded')
  update({ uninstallFails: true })
  assert.equal((await run('forge.uninstall', input)).state, 'failed', 'a rejected uninstall is not reported as done')
  update({ uninstallFails: false })
  assert.equal((await run('forge.uninstall', input)).state, 'succeeded')
  const [upgrade, , uninstall] = changes()
  assert.deepEqual(upgrade, ['install', '--upgrade', '--environment', 'production', '--site', 'my.atlassian.net', '--product', 'Confluence', '--confirm-scopes', '--non-interactive'])
  assert.deepEqual(uninstall, ['uninstall', '--installation-id', 'i2', '--environment', 'production', '--non-interactive'])
})

test('a deploy can upgrade the outdated sites of its environment', async () => {
  const site = (id, environment, name, status) => ({ id, environment, site: name, product: 'Jira', majorVersion: '2', status })
  const { run, changes, update } = setup({
    installations: [
      site('1', 'development', 'a.atlassian.net', 'Outdated permissions'),
      site('2', 'development', 'b.atlassian.net', 'Outdated app'),
      site('3', 'development', 'c.atlassian.net', 'Up-to-date'),
      site('4', 'production', 'd.atlassian.net', 'Outdated permissions')
    ]
  })
  const upgradedSites = () => changes().filter((args) => args[1] === '--upgrade').map((args) => args[args.indexOf('--site') + 1])
  await run('forge.deploy')
  assert.deepEqual(upgradedSites(), [], 'only when asked')
  update({ failSite: 'a.atlassian.net' })
  const partial = await run('forge.deploy', { upgradeSites: true })
  assert.equal(partial.state, 'failed')
  assert.match(partial.error.message, /^Deployed .* Upgraded Jira on b\.atlassian\.net\. Not upgraded:\nJira on a\.atlassian\.net: You are not an admin/)
  assert.deepEqual(upgradedSites(), ['a.atlassian.net', 'b.atlassian.net'])
  update({ failSite: null, lintError: true, calls: [] })
  assert.equal((await run('forge.deploy', { upgradeSites: true })).error.kind, 'lint_failed')
  assert.deepEqual(upgradedSites(), [], 'not after a failed deploy')
  update({ lintError: false, installations: [] })
  assert.match((await run('forge.deploy', { upgradeSites: true })).result.message, /No site needed an upgrade/)
})

test('reports a failed deploy and allows one job at a time', async () => {
  const { root, run, call, update, waitJob } = setup({ lintError: true })
  const failed = await run('forge.deploy')
  assert.equal(failed.state, 'failed')
  assert.deepEqual(failed.error, { kind: 'lint_failed', message: 'Deploy failed because of lint errors.' })
  update({ lintError: false, hang: true })
  const input = { root, appId: APP, environment: DEV }
  await call('forge.deploy', input)
  await assert.rejects(call('forge.deploy', input), { kind: 'busy' })
  await waitJob((job) => job.log.some((line) => line.startsWith('Deploying')))
  await call('forge.cancel')
  assert.equal((await waitJob()).state, 'cancelled')
})

test('logs in through stdin without exposing the token', async () => {
  const { call, read, posts } = setup({ user: null })
  assert.equal((await call('forge.account')).account, null)
  await assert.rejects(call('forge.login', { email: 'me@example.com', token: 'bad' }), /couldn't log you in/)
  await call('forge.login', { email: 'me@example.com', token: ' good-token\n' })
  assert.equal((await call('forge.account')).account.email, 'me@example.com')
  const login = read().calls.findLast((c) => c.args[0] === 'login')
  assert.equal(login.stdin, 'good-token')
  assert.ok(!JSON.stringify([login.args, posts]).includes('good-token'))
  await call('forge.logout')
  assert.equal((await call('forge.account')).account, null)
})

test('asks for the analytics choice the CLI needs before its first run', async () => {
  const { call, changes } = setup({ analytics: null })
  await assert.rejects(call('forge.account'), { kind: 'analytics_choice' })
  await call('forge.analytics', { allow: false })
  assert.ok((await call('forge.account')).account)
  assert.deepEqual(changes()[0], ['settings', 'set', 'usage-analytics', 'false', '--non-interactive'])
})
