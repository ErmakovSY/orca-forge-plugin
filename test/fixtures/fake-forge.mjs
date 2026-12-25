#!/usr/bin/env node
// Stand-in for the Forge CLI in tests. Records each call and prints what Forge CLI 16.2.0 prints
// for the same command. State lives in the JSON file named by FAKE_FORGE_STATE.
import fs from 'node:fs'

const args = process.argv.slice(2)
const file = process.env.FAKE_FORGE_STATE
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
// Written in one step, because the panel runs several list commands at the same time.
const save = () => {
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(state))
  fs.renameSync(`${file}.${process.pid}`, file)
}
const stdin = args.includes('--read-token') ? fs.readFileSync(0, 'utf8') : undefined
state.calls.push({ args, cwd: process.cwd(), stdin })
save()

const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const has = (...words) => words.every((word, i) => args[i] === word)
const fail = (message) => {
  console.error(`\nError: ${message}\n`)
  process.exit(1)
}
if (!args.includes('--non-interactive')) fail('[MISSING_INPUT] A prompt was reached.')
if (state.analytics === null && !has('settings')) {
  fail('[MISSING_INPUT] Missing required inputs for non-interactive mode.\n\nMissing inputs:\n • usage-analytics   save first with: forge settings set usage-analytics <true|false>')
}

if (has('settings', 'set', 'usage-analytics')) {
  state.analytics = args[3] === 'true'
  save()
} else if (has('login')) {
  if (stdin !== 'good-token') fail("We couldn't log you in. Check your email and API token.")
  state.user = flag('--email')
  save()
  console.log('✔ Logged in as Test User.')
} else if (has('logout')) {
  state.user = null
  save()
} else if (!state.user) {
  console.log('Rerunning the command with --verbose may give more details.')
  fail('[NOT_LOGGED_IN] Not logged in. Run forge login.')
} else if (has('whoami')) {
  console.log(`Logged in as Test User (${state.user})\nAccount ID: acc-1`)
} else if (has('environments', 'list')) {
  console.log(JSON.stringify(state.environments, null, 2))
} else if (has('install', 'list')) {
  console.log(JSON.stringify(state.installations, null, 2))
} else if (has('deploy')) {
  console.log(`Deploying your app to the ${flag('--environment')} environment.`)
  if (state.hang) setInterval(() => {}, 1000)
  else if (state.lintError) fail('[LINT_FAILED] Deploy failed because of lint errors.')
  else console.log('✔ Deployed')
} else if (has('install', '--upgrade')) {
  if (state.failSite === flag('--site')) fail('You are not an admin of this site.')
  console.log('✔ Upgrade complete!')
} else if (has('install')) {
  console.log(state.alreadyInstalled ? 'Your app is already installed in Jira on x.' : '✔ Install complete!')
} else if (has('uninstall')) {
  // The real CLI prints an error but exits with 0 when Atlassian rejects an uninstall.
  if (state.uninstallFails) console.error('\nError: Could not uninstall.\n')
  else {
    state.installations = state.installations.filter((i) => i.id !== flag('--installation-id'))
    save()
  }
} else fail(`unknown command ${args.join(' ')}`)
