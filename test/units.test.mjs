import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkEmail, checkSite, errorFrom, normalizeEnvironments, parseJsonList, parseWhoami, quoteForCmd } from '../worker/forge.mjs'
import { appIdFromManifest, findApps, gitState } from '../worker/project.mjs'

const UUID = '11111111-1111-1111-1111-111111111111'

test('reads JSON lists with notices around them', () => {
  assert.deepEqual(parseJsonList('A notice\n[\n  { "id": "a" }\n]\nBye\n'), [{ id: 'a' }])
  assert.deepEqual(parseJsonList('[]\n'), [])
  assert.equal(parseJsonList('nothing'), null)
})

test('maps CLI errors', () => {
  const error = errorFrom({ code: 1, stdout: '', stderr: '\n\u001b[31mError: [NOT_LOGGED_IN] Not logged in.\u001b[0m\n' })
  assert.deepEqual([error.kind, error.message], ['not_logged_in', 'Not logged in.'])
  assert.equal(errorFrom({ code: 1, stdout: '', stderr: 'Error: fetch failed' }).message, 'fetch failed')
  assert.equal(errorFrom({ code: 2, stdout: '', stderr: '' }).message, 'forge exited with code 2.')
})

test('parses whoami with parentheses in the name', () => {
  assert.deepEqual(parseWhoami('Logged in as Ann (QA) (ann@example.com)\nAccount ID: 1:2'), { name: 'Ann (QA)', email: 'ann@example.com', accountId: '1:2' })
})

test('orders environments and treats unknown types as production', () => {
  const list = normalizeEnvironments([
    { id: '1', type: 'NEW', name: 'x' },
    { id: '2', type: 'DEVELOPMENT', name: 'alpha' },
    { id: '3', type: 'DEVELOPMENT', name: 'development' }
  ])
  assert.deepEqual(list.map((e) => [e.name, e.type]), [['development', 'development'], ['alpha', 'development'], ['x', 'production']])
})

test('checks sites, emails and Windows arguments', () => {
  assert.equal(checkSite('https://Example.atlassian.net/jira', 'Jira'), 'example.atlassian.net')
  assert.equal(checkSite('my-team', 'Bitbucket'), 'bitbucket.org/my-team')
  assert.throws(() => checkSite('x y', 'Jira'))
  assert.throws(() => checkEmail('--help'))
  assert.equal(quoteForCmd('Teamwork Graph'), '"Teamwork Graph"')
  assert.throws(() => quoteForCmd('a&b'))
})

test('reads the app id from manifests', () => {
  assert.equal(appIdFromManifest(`modules: {}\napp:\n  runtime:\n    name: nodejs22.x\n  id: "ari:cloud:ecosystem::app/${UUID}"  # mine\n`).uuid, UUID)
  assert.equal(appIdFromManifest('app:\n  id: something\n'), null)
})

test('finds apps in a monorepo and their uncommitted files', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mono-')))
  for (const dir of ['apps/one', 'apps/two', 'node_modules/three']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true })
    fs.writeFileSync(path.join(root, dir, 'manifest.yml'), `app:\n  id: ari:cloud:ecosystem::app/${UUID}\n`)
  }
  fs.writeFileSync(path.join(root, 'apps/one/package.json'), '{"name":"first"}')
  assert.deepEqual((await findApps(root)).map((a) => [a.dir, a.name]), [['apps/one', 'first'], ['apps/two', 'two']])
  assert.equal((await gitState(root)).git, false)
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  const state = await gitState(path.join(root, 'apps/one'))
  assert.equal(state.branch, 'main')
  assert.deepEqual(state.files.map((f) => f.path), ['manifest.yml', 'package.json'])
})
