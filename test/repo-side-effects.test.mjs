import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

/**
 * A checkout must look the same after its tests run.
 *
 * Tests that build an orchestrator without a session cwd fall back to
 * `process.cwd()` — the checkout itself — and workspace isolation then creates
 * real `superagent/*` worktrees there. The behaviour assertions never notice,
 * because a stale worktree changes nothing they look at.
 *
 * The guards run the files that used to leak against a throwaway clone of this
 * checkout. A clone has its own refs, so suites running in parallel in this
 * checkout cannot add branches to it and turn the assertion into noise; what a
 * guard measures is only what the files it runs themselves do. The second guard
 * counts the fixture directories left in the temp directory instead.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const execFileAsync = promisify(execFile)
const gitOptions = { cwd: root, encoding: 'utf8', windowsHide: true }

let gitReady = false
if (execFileSyncSafe('git', ['--version'])) {
  gitReady = execFileSyncSafe('git', ['rev-parse', '--is-inside-work-tree']) === 'true'
}

function execFileSyncSafe(command, args) {
  try {
    return String(execFileSync(command, args, { ...gitOptions, stdio: ['ignore', 'pipe', 'ignore'] })).trim()
  } catch {
    return ''
  }
}

const withGit = gitReady
  ? test
  : (name, fn) => test(name, { skip: 'this directory is not a git worktree' }, fn)

/**
 * A throwaway copy of this checkout.
 *
 * A clone has its own refs, so suites running in parallel in this checkout
 * cannot add branches to it and turn the assertion into noise; what a guard
 * measures is only what the files it runs actually do.
 */
async function cloneCheckout(t) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'teamlead-guard-'))
  t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const copy = path.join(base, 'repo')
  // `--no-hardlinks` keeps the clone working when the temp directory is on a
  // different filesystem from the checkout.
  await execFileAsync('git', ['clone', '--quiet', '--no-hardlinks', root, copy], gitOptions)
  // A clone only carries committed files; copy the working tree over it so the
  // guard tests the code under review, not whatever HEAD happens to be.
  await fsp.cp(root, copy, {
    recursive: true,
    force: true,
    filter: source => {
      const relative = path.relative(root, source)
      if (!relative) return true
      const top = relative.split(path.sep)[0]
      return !['.git', 'node_modules', '.superagent', 'qa'].includes(top)
    },
  })
  return copy
}

/** Run test files in `copy`; resolves with the outcome instead of throwing. */
async function runTests(copy, files, env = process.env) {
  // `NODE_TEST_CONTEXT` marks this process as a runner child; passing it on
  // makes the nested `node --test` skip every file instead of running it.
  const childEnv = { ...env }
  delete childEnv.NODE_TEST_CONTEXT
  // `execFile` resolves only on exit 0; a rejection (non-zero or a signal) is
  // kept as `ok: false`, so a killed child can never look like a pass.
  const run = () => execFileAsync(process.execPath, [
    '--test',
    '--test-reporter=tap',
    // Same concurrency as `npm test` (2). The default derives from the CPU
    // count, and on a 4-vCPU runner the extra parallelism made the existing SSE
    // ordering test flap.
    '--test-concurrency=2',
    ...files.map(file => path.join('test', file)),
  ], {
    cwd: copy,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  }).then(result => ({ ...result, ok: true }))
    .catch(error => ({ ...error, ok: false }))

  // CI runs `npm test` twice because Windows file locking makes a few timing
  // tests flaky. The guard runs the same files, so it needs the same tolerance;
  // otherwise it reports a known flake as a side effect of the code under test.
  let outcome = await run()
  if (!outcome.ok) outcome = await run()
  return outcome
}

/** Count the worktrees and `superagent/*` branches of one checkout. */
async function footprintAt(directory) {
  const options = { cwd: directory, encoding: 'utf8', windowsHide: true }
  const [worktrees, branches] = await Promise.all([
    execFileAsync('git', ['worktree', 'list', '--porcelain'], options),
    execFileAsync('git', ['branch', '--list', 'superagent/*'], options),
  ])
  return {
    worktrees: String(worktrees.stdout).split('\n').filter(line => line.startsWith('worktree ')).length,
    branches: String(branches.stdout).split('\n').filter(line => line.trim()).length,
  }
}

/**
 * Run directories left under `.superagent/worktrees`; empty when nothing leaked.
 *
 * The directory itself and a `.gitignore` (`*`) are created on purpose, so only
 * subdirectories count: a run that forgot to remove `<runId>` leaves one.
 */
async function runDirectories(directory) {
  try {
    const entries = await fsp.readdir(path.join(directory, '.superagent', 'worktrees'), { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

withGit('the board, inject, plugin and unit tests leave their own checkout clean', async t => {
  const copy = await cloneCheckout(t)

  const before = await footprintAt(copy)
  const child = await runTests(copy, [
    'board.test.mjs',
    'inject.test.mjs',
    'plugin.test.mjs',
    // These build orchestrators without a cwd, so isolation used to create real
    // worktrees here and left one empty run directory (`<runId>`) behind per
    // run; the workers were removed, the run directory was not.
    'audit.test.mjs',
    'console.test.mjs',
    'dialog.test.mjs',
    'direct-and-queue.test.mjs',
    'goal.test.mjs',
    'guard.test.mjs',
    'templates.test.mjs',
    'user-memory.test.mjs',
  ])

  assert.equal(child.signal ?? null, null, `the child was killed by ${child.signal}:\n${child.stderr || child.stdout || ''}`)
  assert.equal(child.ok, true, `the child tests must pass first:\n${child.stderr || child.stdout || ''}`)
  assert.match(String(child.stdout ?? ''), /# pass [1-9]\d*/u, 'the child must actually run the tests')

  const after = await footprintAt(copy)
  assert.ok(after.worktrees <= before.worktrees,
    `the checkout gained ${after.worktrees - before.worktrees} worktree(s)`)
  assert.equal(after.branches, 0, 'the checkout kept superagent/* branches')
  // `git worktree list` and the branch list stay clean even when release only
  // deletes the workers and leaves the run directory itself behind, so the
  // empty `<runId>` directories have to be counted on their own.
  assert.deepEqual(await runDirectories(copy), [],
    'the checkout kept run directories under .superagent/worktrees')
})

withGit('the workspace tests leave no fixture behind in the temp directory', async t => {
  const copy = await cloneCheckout(t)
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'teamlead-guard-tmp-'))
  t.after(() => fsp.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  // `os.tmpdir()` reads TMPDIR on POSIX and TEMP/TMP on Windows; set all three
  // so the fixture directories land where this test can count them.
  const child = await runTests(copy, ['workspace.test.mjs'], { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp })

  assert.equal(child.signal ?? null, null, `the child was killed by ${child.signal}:\n${child.stderr || child.stdout || ''}`)
  assert.equal(child.ok, true, `the child tests must pass first:\n${child.stderr || child.stdout || ''}`)
  assert.match(String(child.stdout ?? ''), /# pass [1-9]\d*/u, 'the child must actually run the tests')

  // Real repositories with real worktrees are the largest thing the suite
  // writes; a run used to leave tens of them behind.
  assert.deepEqual(await fsp.readdir(temp), [], 'the workspace fixtures were left in the temp directory')
})
