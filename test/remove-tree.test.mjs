import assert from 'node:assert/strict'
import { mkdtemp, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { removeTree } from './helpers/remove-tree.mjs'

/** The error a filesystem throws while a handle is still closing. */
function transient(code) {
  return Object.assign(new Error(`spurious ${code}`), { code })
}

test('a transient unlink error is retried instead of failing the cleanup', async () => {
  const calls = []
  await removeTree('ignored', {
    sleep: async () => {},
    remove: async (target, options) => {
      calls.push({ target, options })
      if (calls.length === 1) throw transient('EAGAIN')
    },
  })
  assert.equal(calls.length, 2, 'the first EAGAIN must be retried, not surfaced')
  assert.deepEqual(calls[0].options, { recursive: true, force: true })
})

test('a persistent error is still surfaced after the attempt budget', async () => {
  let calls = 0
  await assert.rejects(
    () => removeTree('ignored', {
      attempts: 3,
      sleep: async () => {},
      remove: async () => {
        calls += 1
        throw transient('EPERM')
      },
    }),
    /spurious EPERM/u,
  )
  assert.equal(calls, 3, 'the budget bounds the retries')
})

test('a non-transient error is not retried, and a real tree is removed', async () => {
  let calls = 0
  await assert.rejects(
    () => removeTree('ignored', {
      sleep: async () => {},
      remove: async () => {
        calls += 1
        throw transient('ENOENT')
      },
    }),
    /spurious ENOENT/u,
  )
  assert.equal(calls, 1)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'superagent-remove-tree-'))
  await removeTree(dir)
  const siblings = await readdir(path.dirname(dir))
  assert.equal(siblings.includes(path.basename(dir)), false)
})
