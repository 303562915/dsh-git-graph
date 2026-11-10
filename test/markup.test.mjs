// Static checks for the page half: the inline script must parse, the new
// auto-commit controls must exist, and both halves must agree on the op names.
// Usage: node test/markup.test.mjs
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
const html = read('../web/index.html')
const host = read('../index.js')

let failures = 0
function check(name, cond, detail = '') {
  const tag = cond ? 'PASS' : 'FAIL'
  if (!cond) failures++
  console.log(`${tag}  ${name}${detail ? '  — ' + detail : ''}`)
}

const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1])
check('exactly one inline script', scripts.length === 1, String(scripts.length))
try {
  new Function(scripts[0])
  check('inline script parses', true)
} catch (err) {
  check('inline script parses', false, err.message)
}

for (const id of ['btnAutoSync', 'asMenu', 'asTarget', 'asEnabled', 'asMinutes', 'asPush', 'asMessage', 'asHint', 'asNow']) {
  check(`#${id} present`, html.includes(`id="${id}"`))
}

for (const op of ['autosyncget', 'autosyncset', 'autosyncnow', 'sessionws']) {
  check(`host implements ${op}`, host.includes(`'${op}'`))
  check(`page calls ${op}`, html.includes(`"${op}"`))
}

check('host exports autoSyncOnce', host.includes('export async function autoSyncOnce'))
check('host registers a repeating tick', host.includes('scheduleEvery(ctx'))
check('page pushes settings on load', html.includes('void initAutoSync();'))
check('page follows the repo switch', html.includes('自动提交跟随当前显示的仓库'))
check('state file lives outside the plugin dir', host.includes('git-graph-autosync.json') && host.includes('DSH_HOME'))
// workspace detection: retry, per-session memory, auto-follow, visible indicator
check('workspace: retry helper', html.includes('async function ensureSessionWs'))
check('workspace: uses the retry helper', html.includes('await ensureSessionWs(false)'))
check('workspace: per-session repo pick', html.includes('gg2-picks'))
check('workspace: workspace wins over the last pick', html.includes('else if (WS_ROOT) current = WS_ROOT;'))
check('workspace: periodic re-resolve', html.includes('WS_RECHECK_AT = Date.now() + 20000'))
check('workspace: follow indicator', html.includes('🗂 跟随工作区'))
check('workspace: failure explains itself', html.includes('未识别到当前对话的工作区'))

console.log(failures === 0 ? '\nAll markup/host checks passed.' : `\n${failures} check(s) FAILED.`)
process.exit(failures === 0 ? 0 : 1)
