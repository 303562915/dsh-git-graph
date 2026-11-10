// Functional test for the auto commit + push core (index.js -> autoSyncOnce).
// Runs against throwaway repositories in the OS temp dir; never touches a real
// repo. Usage: node test/autosync.test.mjs
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { autoSyncOnce } from '../index.js'

let failures = 0
function check(name, cond, detail = '') {
  const tag = cond ? 'PASS' : 'FAIL'
  if (!cond) failures++
  console.log(`${tag}  ${name}${detail ? '  — ' + detail : ''}`)
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
}

const root = mkdtempSync(join(tmpdir(), 'gg-autosync-'))
try {
  /* ---------- fixture: work repo + bare origin ---------- */
  const remote = join(root, 'origin.git')
  const work = join(root, 'work')
  execFileSync('git', ['init', '--bare', remote], { encoding: 'utf8' })
  execFileSync('git', ['init', work], { encoding: 'utf8' })
  git(work, ['config', 'user.name', 'autosync test'])
  git(work, ['config', 'user.email', 'autosync@example.invalid'])
  git(work, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(work, 'a.txt'), 'one\n')
  git(work, ['add', '-A'])
  git(work, ['commit', '-m', 'init'])
  const branch = git(work, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
  git(work, ['remote', 'add', 'origin', remote])
  git(work, ['push', '-u', 'origin', branch])
  const headAfterInit = git(work, ['rev-parse', 'HEAD']).trim()

  /* ---------- 1. commit + push a dirty work tree ---------- */
  writeFileSync(join(work, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(work, 'b.txt'), 'new file\n')
  const first = await autoSyncOnce({ repo: work, push: true, message: 'chore: auto {time} · {count} 项 · {branch} · {files}' })
  check('dirty tree: ok', first.ok === true, JSON.stringify(first.error || ''))
  check('dirty tree: committed', first.committed === true)
  check('dirty tree: changed = 2', first.changed === 2, String(first.changed))
  check('dirty tree: pushed', first.pushed === true, first.pushSummary)
  check('dirty tree: branch resolved', first.branch === branch, first.branch)
  check('dirty tree: template rendered', !!first.message && !first.message.includes('{'), first.message)
  check('dirty tree: local HEAD moved', git(work, ['rev-parse', 'HEAD']).trim() !== headAfterInit)
  const remoteLog = execFileSync('git', ['--git-dir', remote, 'log', '--format=%s', '-1'], { encoding: 'utf8' }).trim()
  check('dirty tree: origin received the commit', remoteLog === first.message, remoteLog)

  /* ---------- 2. clean tree -> no-op ---------- */
  const second = await autoSyncOnce({ repo: work, push: true, message: 'chore: auto' })
  check('clean tree: ok', second.ok === true)
  check('clean tree: skipped no-changes', second.skipped === 'no-changes', second.skipped)
  check('clean tree: nothing committed/pushed', !second.committed && !second.pushed)

  /* ---------- 3. unpushed local commit is pushed on the next tick ---------- */
  writeFileSync(join(work, 'c.txt'), 'late\n')
  git(work, ['add', '-A'])
  git(work, ['commit', '-m', 'manual local commit'])
  const third = await autoSyncOnce({ repo: work, push: true, message: 'chore: auto' })
  check('unpushed commit: pushed', third.ok === true && third.pushed === true && !third.committed, JSON.stringify(third))
  const remoteHead = execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim()
  check('unpushed commit: remote is up to date', remoteHead === git(work, ['rev-parse', 'HEAD']).trim())

  /* ---------- 4. unfinished merge is never auto-committed ---------- */
  writeFileSync(join(work, 'd.txt'), 'during merge\n')
  writeFileSync(join(work, '.git', 'MERGE_HEAD'), headAfterInit + '\n')
  const merge = await autoSyncOnce({ repo: work, push: true, message: 'chore: auto' })
  check('merge in progress: skipped', merge.ok === true && merge.skipped === 'merge-in-progress', JSON.stringify(merge.skipped || merge.error))
  check('merge in progress: nothing committed', merge.committed === false)
  rmSync(join(work, '.git', 'MERGE_HEAD'), { force: true })

  /* ---------- 5. detached HEAD is skipped ---------- */
  const detached = mkdtempSync(join(tmpdir(), 'gg-detached-'))
  execFileSync('git', ['clone', remote, detached], { encoding: 'utf8' })
  git(detached, ['config', 'user.name', 'autosync test'])
  git(detached, ['config', 'user.email', 'autosync@example.invalid'])
  git(detached, ['checkout', '--detach', 'HEAD'])
  const det = await autoSyncOnce({ repo: detached, push: false, message: 'chore: auto' })
  check('detached HEAD: skipped', det.ok === true && det.skipped === 'detached-head', JSON.stringify(det.skipped || det.error))
  rmSync(detached, { recursive: true, force: true })

  /* ---------- 6. push failure keeps the local commit ---------- */
  const offline = mkdtempSync(join(tmpdir(), 'gg-offline-'))
  execFileSync('git', ['init', offline], { encoding: 'utf8' })
  git(offline, ['config', 'user.name', 'autosync test'])
  git(offline, ['config', 'user.email', 'autosync@example.invalid'])
  writeFileSync(join(offline, 'x.txt'), 'x\n')
  const noRemote = await autoSyncOnce({ repo: offline, push: true, message: 'chore: auto {time}' })
  check('no remote: local commit kept', noRemote.committed === true && noRemote.ok === false)
  check('no remote: error reported', !!noRemote.error, noRemote.error)
  check('no remote: HEAD exists', git(offline, ['rev-parse', 'HEAD']).trim().length === 40)
  rmSync(offline, { recursive: true, force: true })

  /* ---------- 7. push disabled only commits ---------- */
  writeFileSync(join(work, 'e.txt'), 'local only\n')
  const noPush = await autoSyncOnce({ repo: work, push: false, message: 'chore: local {count}' })
  check('push off: committed', noPush.ok === true && noPush.committed === true && noPush.pushed === false, JSON.stringify(noPush))
  check('push off: ahead of origin', git(work, ['rev-list', '--count', `origin/${branch}..HEAD`]).trim() === '1')

  /* ---------- 8. bad input ---------- */
  const missing = await autoSyncOnce({ repo: '', push: true })
  check('missing repo: error', missing.ok === false && missing.error === 'missing-repo', missing.error)
  const notRepo = await autoSyncOnce({ repo: root, push: true })
  check('not a git repo: error', notRepo.ok === false && notRepo.error === 'not-a-git-repo', notRepo.error)
} catch (err) {
  failures++
  console.log('FAIL  unexpected exception — ' + (err && err.stack ? err.stack : err))
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }) } catch { /* Windows file locks */ }
}

console.log(failures === 0 ? '\nAll auto-sync checks passed.' : `\n${failures} check(s) FAILED.`)
process.exit(failures === 0 ? 0 : 1)
