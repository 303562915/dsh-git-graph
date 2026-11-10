// Integration test for the Host half: mounts index.js's apply() on a mock
// Cordis context (webServer + timer), then drives the real HTTP handler and the
// real timer tick against throwaway repositories. Never touches a real repo.
// Usage: node test/host-wiring.test.mjs
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
function check(name, cond, detail = '') {
  const tag = cond ? 'PASS' : 'FAIL'
  if (!cond) failures++
  console.log(`${tag}  ${name}${detail ? '  — ' + detail : ''}`)
}
function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const root = mkdtempSync(join(tmpdir(), 'gg-host-'))
// The auto-sync state file must land in the throwaway DSH_HOME, not the real one.
process.env.DSH_HOME = join(root, 'dsh-home')

/* ---------- mock Cordis context ---------- */
let route = null
let tick = null
const fakeSessions = {
  list: () => [
    { id: 's-old', header: { cwd: 'C:/old', createdAt: 1 } },
    { id: 's-new', header: { cwd: 'C:/new', createdAt: 5 } },
    { id: 's-nocwd', header: { createdAt: 9 } },
  ],
  get(id) { return this.list().find((s) => s.id === id) },
}
const fakeWorkingDirectory = {
  defaultDirectory: 'C:/default',
  // the service wins over the session header when it knows a directory
  get: (session) => (session && session.id === 's-new' ? 'C:/new-wd' : ''),
}
const ctx = {
  webServer: { register: (r) => { route = r; return () => {} } },
  interval: (fn) => { tick = fn; return () => {} },
  on: () => {},
  get: (name) => (name === 'sessions' ? fakeSessions : name === 'workingDirectory' ? fakeWorkingDirectory : undefined),
}

/** GET one /git-graph/api URL through the plugin's own handler. */
async function api(query) {
  const res = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = body },
  }
  await route.handler({ url: '/git-graph/api?' + query }, res)
  let json = null
  try { json = JSON.parse(res.body) } catch { /* non-JSON */ }
  return { status: res.status, json, body: res.body }
}

try {
  /* ---------- fixture ---------- */
  const remote = join(root, 'origin.git')
  const work = join(root, 'work')
  execFileSync('git', ['init', '--bare', remote], { encoding: 'utf8' })
  execFileSync('git', ['init', work], { encoding: 'utf8' })
  git(work, ['config', 'user.name', 'host test'])
  git(work, ['config', 'user.email', 'host@example.invalid'])
  writeFileSync(join(work, 'a.txt'), 'one\n')
  git(work, ['add', '-A'])
  git(work, ['commit', '-m', 'init'])
  const branch = git(work, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
  git(work, ['remote', 'add', 'origin', remote])
  git(work, ['push', '-u', 'origin', branch])

  const mod = await import('../index.js')
  mod.apply(ctx, {})
  check('route registered', !!route && route.path === '/git-graph', route && route.path)
  check('timer registered', typeof tick === 'function')

  /* ---------- 0. session workspace lookup (ctx.sessions + ctx.workingDirectory) ---------- */
  const wsNew = await api('op=sessionws&sid=s-new')
  check('sessionws: service directory wins', wsNew.json.ok === true && wsNew.json.cwd === 'C:/new-wd' && wsNew.json.source === 'session', wsNew.body)
  const wsOld = await api('op=sessionws&sid=s-old')
  check('sessionws: session header fallback', wsOld.json.cwd === 'C:/old' && wsOld.json.source === 'session', wsOld.body)
  const wsUnknown = await api('op=sessionws&sid=s-missing')
  check('sessionws: unknown sid -> newest other session', wsUnknown.json.cwd === 'C:/new-wd' && wsUnknown.json.source === 'latest-session', wsUnknown.body)
  const wsNoSid = await api('op=sessionws')
  check('sessionws: no sid -> newest session', wsNoSid.json.ok === true && wsNoSid.json.cwd === 'C:/new-wd', wsNoSid.body)
  const wsNoCwd = await api('op=sessionws&sid=s-nocwd')
  check('sessionws: sid without directory falls back', wsNoCwd.json.ok === true && wsNoCwd.json.cwd === 'C:/new-wd', wsNoCwd.body)

  /* ---------- 1. defaults ---------- */
  const initial = await api('op=autosyncget')
  check('get: ok', initial.json && initial.json.ok === true)
  check('get: disabled by default', initial.json.config.enabled === false)
  check('get: interval default 1', initial.json.config.intervalMinutes === 1, String(initial.json.config.intervalMinutes))
  check('get: no repo yet', initial.json.config.repo === '')

  /* ---------- 1b. enabling without any repo is refused ---------- */
  const noRepo = await api('op=autosyncset&enabled=1&minutes=5')
  check('enable without repo rejected', noRepo.status === 400 && noRepo.json.error === 'missing-repo', noRepo.body)

  /* ---------- 2. enable on a repo ---------- */
  const set = await api('op=autosyncset&repo=' + encodeURIComponent(work) + '&enabled=1&minutes=1&push=1&message=' + encodeURIComponent('chore: auto {time} ({count})'))
  check('set: ok', set.json && set.json.ok === true, set.body)
  check('set: enabled', set.json.config.enabled === true)
  check('set: repo adopted', set.json.config.repo.replace(/\\/g, '/') === work.replace(/\\/g, '/'), set.json.config.repo)
  check('set: first run due on the next tick', set.json.config.nextRun > 0 && set.json.config.nextRun <= Date.now() + 20000, String(set.json.config.nextRun - Date.now()))

  /* ---------- 3. the timer tick commits + pushes ---------- */
  const before = execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim()
  writeFileSync(join(work, 'b.txt'), 'timer change\n')
  tick() // the plugin schedules `void runAutoSync(false)`
  let after = before
  for (let i = 0; i < 40 && after === before; i++) {
    await sleep(250)
    after = execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim()
  }
  check('tick: origin advanced', after !== before)
  const subject = execFileSync('git', ['--git-dir', remote, 'log', '--format=%s', '-1'], { encoding: 'utf8' }).trim()
  check('tick: templated message pushed', /^chore: auto \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(1\)$/.test(subject), subject)

  /* ---------- 4. status reflects the tick (the tick finishes a moment after
     the remote ref moves, so poll instead of reading once) ---------- */
  let status = await api('op=autosyncget')
  for (let i = 0; i < 40 && !(status.json.status && status.json.status.committed); i++) {
    await sleep(250)
    status = await api('op=autosyncget')
  }
  check('status: last result stored', !!status.json.status && status.json.status.committed === true && status.json.status.pushed === true, JSON.stringify(status.json.status))
  check('status: lastRun set', status.json.config.lastRun > 0)

  /* ---------- 5. interval gating: an immediate second tick does nothing ---------- */
  const before2 = after
  writeFileSync(join(work, 'c.txt'), 'too soon\n')
  tick()
  await sleep(1200)
  const stillBefore = execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim()
  check('gating: not due yet -> no new commit', stillBefore === before2, stillBefore)

  /* ---------- 6. "run once now" ignores the schedule ---------- */
  const now = await api('op=autosyncnow')
  check('now: ok', now.json && now.json.ok === true, now.body)
  check('now: committed + pushed', now.json.result.committed === true && now.json.result.pushed === true, JSON.stringify(now.json.result))
  const remoteFiles = execFileSync('git', ['--git-dir', remote, 'ls-tree', '--name-only', '-r', `refs/heads/${branch}`], { encoding: 'utf8' })
  check('now: c.txt reached origin', remoteFiles.includes('c.txt'), remoteFiles.trim().split('\n').join(','))

  /* ---------- 7. junk input is rejected ---------- */
  const badRepo = await api('op=autosyncset&repo=' + encodeURIComponent(root) + '&enabled=1')
  check('bad repo rejected', badRepo.status === 400 && badRepo.json.error === 'not-a-git-repo', badRepo.body)

  /* ---------- 8. settings persisted outside the plugin directory ---------- */
  const stateFile = join(process.env.DSH_HOME, 'git-graph-autosync.json')
  const state = JSON.parse(readFileSync(stateFile, 'utf8'))
  check('state file written', !!state, stateFile)
  check('state file: enabled', state.enabled === true)
  check('state file: repo', String(state.repo).replace(/\\/g, '/') === work.replace(/\\/g, '/'), state.repo)
  check('state file: message', state.message === 'chore: auto {time} ({count})', state.message)

  /* ---------- 9. a reload keeps the settings and re-registers the repo ---------- */
  route = null; tick = null
  mod.apply(ctx, {})
  const reloaded = await api('op=autosyncget')
  check('reload: settings survive', reloaded.json.config.enabled === true && reloaded.json.config.repo.replace(/\\/g, '/') === work.replace(/\\/g, '/'))
  check('reload: restart does not fire immediately', reloaded.json.config.nextRun > Date.now(), String(reloaded.json.config.nextRun - Date.now()))

  /* ---------- 10. without the optional services the lookup degrades, never throws ---------- */
  const bare = { webServer: { register: () => () => {} }, interval: () => () => {}, on: () => {} }
  let wsRoute = null
  bare.webServer.register = (r) => { wsRoute = r; return () => {} }
  mod.apply(bare, {})
  const res = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = body },
  }
  await wsRoute.handler({ url: '/git-graph/api?op=sessionws&sid=whatever' }, res)
  const bareJson = JSON.parse(res.body)
  check('sessionws: no services -> ok with empty cwd', bareJson.ok === true && bareJson.cwd === '', res.body)
  await wsRoute.handler({ url: '/git-graph/api?op=autosyncget' }, res)
  const bareSync = JSON.parse(res.body)
  check('autosync: works without session services', bareSync.ok === true && typeof bareSync.config.intervalMinutes === 'number', res.body)

  /* ---------- 11. a context that THROWS when reading ctx.interval (Cordis does
     that without `timer` in inject) must still mount and still schedule: this
     exact failure once kept the whole plugin row from activating. ---------- */
  {
    let route2 = null
    const thrower = {
      webServer: { register: (r) => { route2 = r; return () => {} } },
      on: () => {},
      get: () => undefined,
    }
    for (const key of ['interval', 'setInterval']) {
      Object.defineProperty(thrower, key, {
        get() { throw new Error(`cannot get property "timer" without inject`) },
      })
    }
    const realSetInterval = globalThis.setInterval
    let scheduled = null
    globalThis.setInterval = (fn, ms) => { scheduled = { fn, ms }; return 0 }
    let threw = ''
    try { mod.apply(thrower, {}) } catch (err) { threw = String((err && err.message) || err) }
    finally { globalThis.setInterval = realSetInterval }
    check('timer access throws: plugin still activates', threw === '' && !!route2, threw || (route2 ? 'mounted' : 'route not registered'))
    check('timer access throws: falls back to a plain interval', !!scheduled && scheduled.ms === 15000, JSON.stringify(scheduled && scheduled.ms))
  }

  /* ---------- 12. Cordis-like strict context: reading ANY service property it
     did not inject throws. apply() must survive that class of bug (it once kept
     the whole plugin row from activating) and still answer its ops. ---------- */
  {
    let route3 = null
    const base = {
      webServer: { register: (r) => { route3 = r; return () => {} } },
      on: () => {},
      get: () => undefined,
    }
    const strict = new Proxy(base, {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined
        if (prop in target) return target[prop]
        throw new Error(`cannot get property "${prop}" without inject`)
      },
    })
    let threw = ''
    try { mod.apply(strict, {}) } catch (err) { threw = String((err && err.message) || err) }
    check('strict ctx: plugin still activates', threw === '' && !!route3, threw || (route3 ? 'mounted' : 'no route'))
    if (route3) {
      const strictRes = { status: 0, body: '', writeHead(s) { this.status = s }, end(b) { this.body = b } }
      let opErr = ''
      try { await route3.handler({ url: '/git-graph/api?op=sessionws&sid=x' }, strictRes) } catch (err) { opErr = String((err && err.message) || err) }
      let parsed = null
      try { parsed = JSON.parse(strictRes.body) } catch { parsed = null }
      check('strict ctx: sessionws still answers', opErr === '' && !!parsed && parsed.ok === true, opErr || strictRes.body)
    }
  }
} catch (err) {
  failures++
  console.log('FAIL  unexpected exception — ' + (err && err.stack ? err.stack : err))
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }) } catch { /* Windows locks */ }
}

console.log(failures === 0 ? '\nAll host wiring checks passed.' : `\n${failures} check(s) FAILED.`)
process.exit(failures === 0 ? 0 : 1)
