// Forge panel: the logged-in account, the Forge app of the workspace, its environments (one is
// the deploy target) and the sites it is installed on. All CLI and Git work happens in the worker
// (worker/main.mjs); this page only draws and sends requests.

const $ = (id) => document.getElementById(id)

const state = {
  workspaceId: null,
  contextLoaded: false,
  contextError: null,
  apps: [],
  app: null,
  account: undefined, // undefined: loading, null: logged out
  accountError: null,
  git: null,
  environments: null,
  environmentsError: null,
  selected: null, // name of the target environment
  installations: null,
  installationsError: null,
  loginOpen: false,
  installOpen: false,
  busy: false, // a request that starts a job or changes the login is on its way
  job: null,
  dismissedJob: null,
  loadedAt: 0
}
// Grows with every full reload, so that answers for an earlier app or account are dropped.
let generation = 0

async function request(name, input = {}, timeoutMs = 100000) {
  const reply = await orca.plugin.request(name, input, { timeoutMs })
  if (!reply?.ok) {
    const error = new Error(reply?.error?.message ?? 'Request failed')
    error.kind = reply?.error?.kind
    throw error
  }
  return reply.value
}

// ----- Remembered choices -------------------------------------------------------------------

function remember(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Storage unavailable; the choice is just not remembered.
  }
}

function recall(key) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const appKey = () => `forge:app:${state.workspaceId}`
const environmentKey = () => `forge:env:${state.app.appId}`

// ----- Loading ------------------------------------------------------------------------------

async function loadContext() {
  try {
    const { workspace, apps } = await request('forge.context')
    state.workspaceId = workspace?.id ?? null
    state.apps = apps
    state.contextError = null
    const wanted = state.app?.root ?? null
    const saved = recall(appKey())
    state.app = apps.find((a) => a.root === wanted) ?? apps.find((a) => a.root === saved) ?? apps[0] ?? null
  } catch (error) {
    state.apps = []
    state.app = null
    state.contextError = error.message
  }
  state.contextLoaded = true
}

/** Reads everything again. */
async function reload() {
  const mine = ++generation
  state.accountError = null
  await loadContext()
  if (mine !== generation) return
  clearAppData()
  render()
  loadGit(mine)
  await loadAccount(mine)
  if (mine === generation && state.account) await loadAppData(mine)
}

function clearAppData() {
  state.git = null
  state.environments = null
  state.environmentsError = null
  state.installations = null
  state.installationsError = null
}

async function loadAccount(mine = generation) {
  try {
    const { account } = await request('forge.account')
    if (mine !== generation) return
    state.account = account
    state.accountError = null
  } catch (error) {
    if (mine !== generation) return
    state.account = null
    state.accountError = error
  }
  render()
}

async function loadGit(mine = generation) {
  if (!state.app) return
  const git = await request('forge.git', { root: state.app.root }).catch(() => null)
  if (mine !== generation) return
  state.git = git
  render()
}

async function loadAppData(mine = generation) {
  if (!state.app) return
  state.loadedAt = Date.now()
  await Promise.all([loadEnvironments(mine), loadInstallations(mine)])
}

async function loadEnvironments(mine = generation) {
  try {
    const { environments } = await request('forge.environments', { root: state.app.root })
    if (mine !== generation) return
    state.environments = environments
    state.environmentsError = null
    const wanted = recall(environmentKey())
    // Never fall back to production: without a remembered choice the first one is development.
    const fallback = environments.find((e) => e.type === 'development')
    state.selected = (environments.find((e) => e.name === wanted) ?? fallback)?.name ?? null
  } catch (error) {
    if (mine !== generation) return
    state.environments = null
    state.environmentsError = error.message
  }
  render()
}

async function loadInstallations(mine = generation) {
  try {
    const { installations } = await request('forge.installations', { root: state.app.root })
    if (mine !== generation) return
    state.installations = installations
    state.installationsError = null
  } catch (error) {
    if (mine !== generation) return
    state.installations = null
    state.installationsError = error.message
  }
  render()
}

// ----- Drawing ------------------------------------------------------------------------------

function render() {
  renderAccount()
  renderApp()
  renderEnvironments()
  renderInstallations()
  renderJob()
  renderFooter()
}

const running = () => state.job?.state === 'running'
const locked = () => running() || state.busy
const environment = () => state.environments?.find((e) => e.name === state.selected) ?? null

function renderAccount() {
  const box = $('account')
  box.replaceChildren()
  $('login-form').hidden = !state.loginOpen
  $('login-submit').disabled = state.busy
  if (state.accountError?.kind === 'analytics_choice') {
    box.append(
      div('', 'May the Forge CLI send usage analytics to Atlassian? It asks this once before it can run here.'),
      row('row-buttons', button('Allow', 'btn btn-small', () => chooseAnalytics(true)), button("Don't allow", 'btn btn-small', () => chooseAnalytics(false)))
    )
    return
  }
  if (state.accountError) {
    box.append(div('error-text', state.accountError.message))
    return
  }
  if (state.account === undefined) {
    box.append(div('muted', 'Checking the login…'))
    return
  }
  if (state.account === null) {
    if (!state.loginOpen) box.append(row('line', div('grow muted', 'Not logged in'), button('Log in', 'btn btn-small btn-primary', () => openLogin(true))))
    return
  }
  const { name, email } = state.account
  const logout = button('Log out', 'btn btn-small', () =>
    ask(`Log out ${email}? This also logs the Forge CLI out in your terminal.`, 'Log out', logOut)
  )
  logout.disabled = locked()
  box.append(row('line', stack(name, email), logout))
}

function renderApp() {
  const box = $('app-info')
  box.replaceChildren()
  $('console').hidden = !state.app
  if (!state.contextLoaded) {
    box.append(div('muted', 'Looking for a Forge app…'))
    return
  }
  if (state.contextError) {
    box.append(div('error-text', state.contextError))
    return
  }
  if (!state.app) {
    box.append(div('muted', 'No Forge app here. Open a workspace that has a manifest.yml with an app id.'))
    return
  }
  if (state.apps.length > 1) {
    const select = document.createElement('select')
    select.className = 'select'
    select.setAttribute('aria-label', 'Forge app')
    for (const app of state.apps) select.add(new Option(`${app.name} (${app.dir})`, app.root, false, app === state.app))
    select.disabled = locked()
    select.addEventListener('change', () => chooseApp(select.value))
    box.append(select)
  } else {
    const name = div('name', state.app.name)
    name.title = state.app.root
    box.append(name)
  }
  if (!state.git?.git) return
  const { branch, files } = state.git
  const summary = `${branch ?? 'Detached HEAD'} · ${files.length === 0 ? 'no uncommitted changes' : `${files.length} uncommitted ${files.length === 1 ? 'file' : 'files'}`}`
  if (files.length === 0) {
    box.append(div('sub', summary))
    return
  }
  const details = document.createElement('details')
  details.open = state.filesOpen === true
  details.addEventListener('toggle', () => (state.filesOpen = details.open))
  const head = document.createElement('summary')
  head.textContent = summary
  details.append(head)
  for (const file of files.slice(0, 200)) {
    const line = div(`file status-${file.status}`, file.path)
    line.title = `${file.path} (${file.status})`
    details.append(line)
  }
  if (files.length > 200) details.append(div('sub', `and ${files.length - 200} more`))
  box.append(details)
}

function renderEnvironments() {
  $('environments-section').hidden = !state.app || !state.account
  const list = $('environments')
  list.replaceChildren()
  if (state.environmentsError) {
    list.append(div('placeholder error-text', state.environmentsError))
    return
  }
  if (!state.environments) {
    list.append(div('placeholder', 'Loading environments…'))
    return
  }
  for (const env of state.environments) {
    const item = document.createElement('label')
    item.className = `item${env.name === state.selected ? ' selected' : ''}`
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'environment'
    radio.checked = env.name === state.selected
    radio.disabled = locked()
    radio.addEventListener('change', () => {
      state.selected = env.name
      remember(environmentKey(), env.name)
      closeNotice()
      render()
    })
    item.append(radio, stack(env.name, env.updatedAt ? `updated ${ago(env.updatedAt)}` : ''), div(`badge type-${env.type}`, env.type))
    list.append(item)
  }
}

function renderInstallations() {
  const env = environment()
  $('installations-section').hidden = !state.app || !state.account || !env
  if (!env) return
  $('installations-title').textContent = `${env.name} installed on`
  $('install-form').hidden = !state.installOpen
  $('install-open').disabled = locked()
  $('install-submit').disabled = locked()
  const list = $('installations')
  list.replaceChildren()
  if (state.installationsError) {
    list.append(div('placeholder error-text', state.installationsError))
    return
  }
  if (!state.installations) {
    list.append(div('placeholder', 'Loading installations…'))
    return
  }
  const here = state.installations.filter((i) => i.environment === env.name)
  if (here.length === 0) {
    list.append(div('placeholder', 'Not installed on any site yet. Deploy first, then use + Install.'))
  }
  for (const item of here) {
    const place = item.site ?? `Unit ${item.unit ?? ''}`
    const dot = div(`dot ${item.upToDate ? 'ok' : 'warn'}`)
    const text = stack(place, [item.products ?? item.connections.join(', '), item.version && `v${item.version}`, item.status].filter(Boolean).join(' · '))
    const entry = row('item', dot, text)
    if (!item.upToDate && item.site) {
      const upgrade = button('Upgrade', 'btn btn-small', () =>
        ask(
          `Upgrade ${state.app.name} (${env.name}) in ${item.product} on ${place}? This grants the app any new permissions of the latest version.`,
          'Upgrade',
          () => start('forge.upgrade', env, { installation: item }),
          env.type === 'production'
        )
      )
      upgrade.disabled = locked()
      entry.append(upgrade)
    }
    if (item.site) entry.append(iconButton('↗', `Open ${place}`, () => open('site', { site: item.site })))
    const remove = iconButton('🗑', `Uninstall from ${place}`, () =>
      ask(
        `Uninstall ${state.app.name} (${env.name}) from ${item.product ? `${item.product} on ` : ''}${place}? People there lose access to the app.`,
        'Uninstall',
        () => start('forge.uninstall', env, { installation: item }),
        true
      )
    )
    remove.disabled = locked()
    entry.append(remove)
    list.append(entry)
  }
}

function renderFooter() {
  const env = environment()
  const usable = Boolean(state.app && state.account && env)
  $('target').className = `target ${usable ? `type-${env.type}` : 'none'}`
  $('target-name').textContent = usable ? env.name : 'No target'
  $('target-type').hidden = !usable || env.name === env.type
  $('target-type').className = `badge type-${env?.type}`
  $('target-type').textContent = env?.type ?? ''
  $('target-sub').textContent = usable
    ? `${state.app.name}${state.git?.branch ? ` from ${state.git.branch}` : ''}${state.git?.files.length ? ', including uncommitted files' : ''}`
    : !state.app ? 'Open a Forge app.' : !state.account ? 'Log in to Atlassian.' : 'Pick an environment above.'
  $('upgrade-sites').disabled = locked()
  const deploy = $('deploy')
  deploy.disabled = !usable || locked()
  deploy.classList.toggle('danger', usable && env.type === 'production')
  deploy.textContent = usable ? `Deploy to ${env.name}` : 'Deploy'
}

const STATE_LABEL = { running: 'Running', succeeded: 'Done', failed: 'Failed', cancelled: 'Cancelled' }

function renderJob() {
  const { job } = state
  const box = $('job')
  const previousLog = box.querySelector('.job-log')
  const stick = !previousLog || previousLog.scrollTop + previousLog.clientHeight >= previousLog.scrollHeight - 8
  const scrollTop = previousLog?.scrollTop ?? 0
  box.replaceChildren()
  box.hidden = !job || state.dismissedJob === job.id
  if (box.hidden) return
  box.className = `job ${job.state}`
  const head = row('line')
  if (job.state === 'running') head.append(div('spinner'))
  const title = div('grow name', job.title)
  title.title = job.title
  head.append(title, div('job-state', STATE_LABEL[job.state]))
  if (job.state === 'running') {
    head.append(button('Cancel', 'btn btn-small', () => request('forge.cancel').catch((error) => notice(error.message))))
  } else {
    head.append(
      iconButton('×', 'Dismiss', () => {
        state.dismissedJob = job.id
        renderJob()
      })
    )
  }
  box.append(head)
  if (job.result?.message) box.append(div('message', job.result.message))
  if (job.error?.message) box.append(div(`message${job.state === 'failed' ? ' error-text' : ''}`, job.error.message))
  if (job.log.length) {
    const log = div('job-log', job.log.join('\n'))
    box.append(log)
    log.scrollTop = stick ? log.scrollHeight : scrollTop
  }
}

// ----- Actions ------------------------------------------------------------------------------

/** Starts a job for the app and environment shown right now. */
async function start(name, env, extra = {}) {
  if (locked()) return
  state.busy = true
  closeNotice()
  render()
  try {
    const { job } = await request(name, { root: state.app.root, appId: state.app.appId, environment: env, ...extra })
    state.installOpen = false
    setJob(job)
  } catch (error) {
    notice(error.message)
  } finally {
    state.busy = false
    render()
  }
}

function deploy() {
  const env = environment()
  if (!env) return
  const input = { upgradeSites: $('upgrade-sites').checked }
  if (env.type !== 'production') {
    start('forge.deploy', env, input)
    return
  }
  const sites = input.upgradeSites
    ? 'Every outdated site is then upgraded too, which approves any new permissions there.'
    : 'Sites with the app installed get compatible updates automatically.'
  ask(
    `Deploy ${state.app.name} to PRODUCTION (${env.name})? ${sites}`,
    'Deploy to production',
    () => start('forge.deploy', env, input),
    true
  )
}

function setJob(job) {
  const previous = state.job
  // A late reply to the start request must not replace a newer update for the same job.
  if (job && previous?.id === job.id && previous.state !== 'running' && job.state === 'running') return
  state.job = job
  render()
  if (!job || job.state === 'running') return
  if (previous?.id === job.id && previous.state !== 'running') return
  if (job.error?.kind === 'not_logged_in') reload()
  else if (state.account && state.app) {
    loadAppData()
    loadGit()
  }
}

async function submitLogin(event) {
  event.preventDefault()
  if (state.busy) return
  state.busy = true
  $('login-error').hidden = true
  render()
  try {
    await request('forge.login', { email: $('login-email').value, token: $('login-token').value })
    openLogin(false)
    state.account = undefined
    reload()
  } catch (error) {
    if (error.kind === 'analytics_choice') {
      state.accountError = error
    } else {
      $('login-error').textContent = error.message
      $('login-error').hidden = false
    }
  } finally {
    state.busy = false
    render()
  }
}

function openLogin(open) {
  state.loginOpen = open
  $('login-token').value = ''
  $('login-error').hidden = true
  render()
  if (open) $('login-email').focus()
}

async function logOut() {
  try {
    await request('forge.logout')
    state.account = undefined
    reload()
  } catch (error) {
    notice(error.message)
  }
}

async function chooseAnalytics(allow) {
  try {
    await request('forge.analytics', { allow })
    state.account = undefined
    reload()
  } catch (error) {
    notice(error.message)
  }
}

function chooseApp(root) {
  remember(appKey(), root)
  state.app = state.apps.find((app) => app.root === root)
  const mine = ++generation
  clearAppData()
  closeNotice()
  render()
  loadGit(mine)
  if (state.account) loadAppData(mine)
  else loadAccount(mine).then(() => state.account && loadAppData(mine))
}

function open(what, extra = {}) {
  request('forge.open', { what, root: state.app?.root, ...extra }).catch((error) => notice(error.message))
}

/** Asks for confirmation above the deploy button. */
function ask(text, action, run, danger = false) {
  const box = $('notice')
  const yes = button(action, `btn ${danger ? 'danger' : 'btn-primary'}`, () => {
    closeNotice()
    run()
  })
  box.replaceChildren(div('', text), row('row-buttons', yes, button('Cancel', 'btn', closeNotice)))
  box.className = `notice${danger ? ' danger-border' : ''}`
  box.hidden = false
  yes.focus()
}

function notice(message) {
  const box = $('notice')
  box.replaceChildren(div('error-text', message), row('row-buttons', button('OK', 'btn btn-small', closeNotice)))
  box.className = 'notice danger-border'
  box.hidden = false
}

function closeNotice() {
  $('notice').hidden = true
}

// ----- Helpers ------------------------------------------------------------------------------

function div(className, text) {
  const el = document.createElement('div')
  if (className) el.className = className
  if (text !== undefined) el.textContent = text
  return el
}

function row(className, ...children) {
  const el = div(className)
  el.append(...children)
  return el
}

/** A name with a smaller line under it. */
function stack(name, sub) {
  const title = div('name', name)
  title.title = name
  const el = row('grow', title)
  if (sub) {
    const line = div('sub', sub)
    line.title = sub
    el.append(line)
  }
  return el
}

function button(text, className, onClick) {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = className
  el.textContent = text
  el.addEventListener('click', onClick)
  return el
}

function iconButton(icon, label, onClick) {
  const el = button(icon, 'icon-btn', onClick)
  el.title = label
  el.setAttribute('aria-label', label)
  return el
}

function ago(iso) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`
  const days = Math.round(minutes / 1440)
  return days < 60 ? `${days} d ago` : new Date(iso).toLocaleDateString()
}

// ----- Wiring -------------------------------------------------------------------------------

$('refresh').addEventListener('click', () => reload())
$('console').addEventListener('click', () => open('console'))
$('token-page').addEventListener('click', () => open('tokens'))
$('login-form').addEventListener('submit', submitLogin)
$('login-cancel').addEventListener('click', () => openLogin(false))
$('install-open').addEventListener('click', () => {
  state.installOpen = !state.installOpen
  render()
  if (state.installOpen) $('install-site').focus()
})
$('install-cancel').addEventListener('click', () => {
  state.installOpen = false
  render()
})
$('install-product').addEventListener('change', () => {
  const bitbucket = $('install-product').value === 'Bitbucket'
  $('install-site-label').textContent = bitbucket ? 'Workspace' : 'Site'
  $('install-site').placeholder = bitbucket ? 'bitbucket.org/my-workspace' : 'example.atlassian.net'
})
$('install-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const env = environment()
  if (!env) return
  const input = { site: $('install-site').value, product: $('install-product').value }
  const run = () => start('forge.install', env, input)
  if (env.type === 'production') ask(`Install the PRODUCTION version of ${state.app.name} in ${input.product} on ${input.site}?`, 'Install', run, true)
  else run()
})
$('deploy').addEventListener('click', deploy)
$('upgrade-sites').checked = recall('forge:upgrade-sites') !== 'no'
$('upgrade-sites').addEventListener('change', () => remember('forge:upgrade-sites', $('upgrade-sites').checked ? 'yes' : 'no'))

orca.plugin.on('forge.job', ({ job }) => setJob(job))

let contextTimer
orca.on('workspace.changed', () => {
  clearTimeout(contextTimer)
  contextTimer = setTimeout(async () => {
    const before = `${state.workspaceId}|${state.app?.root}|${state.app?.appId}`
    await loadContext()
    if (`${state.workspaceId}|${state.app?.root}|${state.app?.appId}` === before) {
      loadGit()
      return
    }
    const mine = ++generation
    clearAppData()
    closeNotice()
    render()
    loadGit(mine)
    if (state.account) loadAppData(mine)
    else loadAccount(mine).then(() => state.account && loadAppData(mine))
  }, 150)
})

window.addEventListener('focus', () => {
  if (!state.app || locked()) return
  loadGit()
  if (state.account && Date.now() - state.loadedAt > 60000) loadAppData()
})

render()
reload()
request('forge.job')
  .then(({ job }) => job && !state.job && setJob(job))
  .catch(() => {})
