import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import test from 'node:test'

/**
 * The five deterministic scenarios are run by `npm run check` (and therefore by
 * CI). They used to be spawned from here as well, which meant the same script
 * ran up to four times per build and a flaky scenario could fail the test job
 * before the gate was even reached. Only the helper with no other caller is
 * covered here; the scenarios themselves are covered where they actually gate.
 */

test('a failing assertion is not swallowed by workspace cleanup (finally regression)', async () => {
  const { withWorkspace } = await import('../scripts/eval-first-run.mjs')
  await assert.rejects(
    withWorkspace(async () => { throw new Error('sentinel assertion failure') }),
    /sentinel assertion failure/u,
  )
})

test('withWorkspace hands out a workspace, then removes the whole run directory', async () => {
  const { withWorkspace } = await import('../scripts/eval-first-run.mjs')
  let seen
  await withWorkspace(async workspace => {
    seen = workspace
    await access(workspace.cwd)
    assert.notEqual(workspace.cwd, process.cwd(), 'the evaluation must not run in the repository')
    assert.ok(workspace.cwd.startsWith(workspace.base), 'the workspace must live inside the run directory')
  })
  await assert.rejects(access(seen.base), 'a finished workspace must be cleaned up')
})

test('the evaluation still declares exactly the five documented scenarios', async () => {
  // Dropping a case from the script used to go unnoticed: `check` then printed
  // "4/4 场景通过" and stayed green. The list is the coverage, so it is asserted.
  const { CASES } = await import('../scripts/eval-first-run.mjs')
  assert.deepEqual(CASES.map(([name]) => name), [
    'quick',
    'multi',
    'deliverable-report-only',
    'deliverable-short-rejected',
    'auth-classification',
  ])
})
