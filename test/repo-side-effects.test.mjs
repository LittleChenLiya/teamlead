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
 * The guard runs the files that used to leak against a throwaway clone of this
 * checkout. A clone has its own refs, so suites running in parallel in this
 * checkout cannot add branches to it and turn the assertion into noise; what the
 * guard measures is only what the three files themselves do.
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

withGit('the board, inject and plugin tests leave their own checkout clean', async t => {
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

  const before = await footprintAt(copy)
  // `NODE_TEST_CONTEXT` marks this process as a runner child; passing it on
  // makes the nested `node --test` skip every file instead of running it.
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  // `execFile` resolves only on exit 0; a rejection (non-zero or a signal) is
  // kept as `ok: false`, so a killed child can never look like a pass.
  const child = await execFileAsync(process.execPath, [
    '--test',
    '--test-reporter=tap',
    path.join('test', 'board.test.mjs'),
    path.join('test', 'inject.test.mjs'),
    path.join('test', 'plugin.test.mjs'),
  ], {
    cwd: copy,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  }).then(result => ({ ...result, ok: true }))
    .catch(error => ({ ...error, ok: false }))

  assert.equal(child.signal ?? null, null, `the child was killed by ${child.signal}:\n${child.stderr ?? ''}`)
  assert.equal(child.ok, true, `the child tests must pass first:\n${child.stderr ?? child.stdout}`)
  assert.match(String(child.stdout ?? ''), /# pass [1-9]\d*/u, 'the child must actually run the tests')

  const after = await footprintAt(copy)
  assert.ok(after.worktrees <= before.worktrees,
    `the checkout gained ${after.worktrees - before.worktrees} worktree(s)`)
  assert.equal(after.branches, 0, 'the checkout kept superagent/* branches')
})
