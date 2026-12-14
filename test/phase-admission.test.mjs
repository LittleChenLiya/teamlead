import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createPhaseAdmission } from '../lib/phase-admission.js'

async function fixture(t, options = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'superagent-phase-admission-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return { root, gate: createPhaseAdmission({ file: path.join(root, 'phase-admission.json'), capacity: 1, ...options }) }
}

test('phase admission is FIFO, idempotent, and enforces the shared capacity', async t => {
  const { gate } = await fixture(t)
  await gate.enqueue('goal-a/phase-a', { goalId: 'goal-a', phaseId: 'phase-a' })
  await gate.enqueue('goal-b/phase-b', { goalId: 'goal-b', phaseId: 'phase-b' })
  assert.deepEqual(await gate.enqueue('goal-a/phase-a'), { admitted: false, position: 1 })
  const first = await gate.acquire('goal-a/phase-a')
  assert.equal(first.admitted, true)
  assert.deepEqual(await gate.acquire('goal-b/phase-b'), { admitted: false, position: 1, active: 1, capacity: 1 })
  assert.equal(await gate.release('goal-a/phase-a', first.lease.leaseId), true)
  const second = await gate.acquire('goal-b/phase-b')
  assert.equal(second.admitted, true)
  assert.equal((await gate.snapshot()).active, 1)
})

test('phase admission requeues a crashed local owner without losing its original FIFO age', async t => {
  const { root, gate } = await fixture(t, { staleAfterMs: 10_000 })
  await gate.enqueue('goal-a/phase-a', { goalId: 'goal-a', phaseId: 'phase-a' })
  const acquired = await gate.acquire('goal-a/phase-a')
  const file = path.join(root, 'phase-admission.json')
  const state = JSON.parse(await fsp.readFile(file, 'utf8'))
  state.leases[0].pid = 2_147_483_647
  state.leases[0].heartbeatAt = new Date(Date.now() - 60_000).toISOString()
  await fsp.writeFile(file, JSON.stringify(state))

  const snapshot = await gate.snapshot()
  assert.equal(snapshot.active, 0)
  assert.equal(snapshot.queued.length, 1)
  assert.equal(snapshot.queued[0].token, 'goal-a/phase-a')
  assert.equal(snapshot.queued[0].attempt, acquired.lease.attempt + 1)
  assert.equal((await gate.acquire('goal-a/phase-a')).admitted, true)
})

test('phase admission honors manual priority over scheduled work', async t => {
  const { gate } = await fixture(t)
  await gate.enqueue('automation/phase', { priority: 20 })
  await gate.enqueue('manual/phase', { priority: 0 })
  assert.equal((await gate.snapshot()).queued[0].token, 'manual/phase')
  assert.equal((await gate.acquire('manual/phase')).admitted, true)
  assert.equal((await gate.acquire('automation/phase')).admitted, false)
})

test('phase admission reuses the lease for a same-process re-entrant acquire', async t => {
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const { root, gate } = await fixture(t, { staleAfterMs: 10_000, now: () => clock })
  await gate.enqueue('goal-a/phase-a', { goalId: 'goal-a', phaseId: 'phase-a' })
  const first = await gate.acquire('goal-a/phase-a')
  assert.equal(first.admitted, true)
  assert.equal(first.lease.attempt, 1)

  clock += 4_000
  const second = await gate.acquire('goal-a/phase-a')
  assert.equal(second.admitted, true)
  assert.equal(second.lease.leaseId, first.lease.leaseId)
  assert.equal(second.lease.heartbeatAt, new Date(clock).toISOString())
  assert.ok(Date.parse(second.lease.heartbeatAt) > Date.parse(first.lease.heartbeatAt))
  assert.equal((await gate.snapshot()).active, 1)

  // 心跳过期时回队，且队列里已有其它排队者：走 stale 分支而不是直接重入
  await gate.enqueue('goal-b/phase-b', { goalId: 'goal-b', phaseId: 'phase-b' })
  clock += 60_000
  const third = await gate.acquire('goal-a/phase-a')
  assert.equal(third.admitted, true)
  assert.equal(third.lease.attempt, 2)
  assert.equal((await gate.snapshot()).active, 1)

  // 其它进程持有的 lease 不算重入；pid 不合法按已死处理，回队
  const file = path.join(root, 'phase-admission.json')
  const state = JSON.parse(await fsp.readFile(file, 'utf8'))
  state.leases[0].pid = process.ppid
  await fsp.writeFile(file, JSON.stringify(state))
  assert.deepEqual(await gate.acquire('goal-a/phase-a'), { admitted: false, position: 0, active: 1, capacity: 1 })
  assert.equal(await gate.heartbeat('goal-a/phase-a', state.leases[0].leaseId), false)

  state.leases[0].pid = 0
  await fsp.writeFile(file, JSON.stringify(state))
  const snapshot = await gate.snapshot()
  assert.equal(snapshot.active, 0)
  assert.deepEqual(snapshot.queued.map(item => ({ token: item.token, attempt: item.attempt })),
    [{ token: 'goal-a/phase-a', attempt: 3 }, { token: 'goal-b/phase-b', attempt: 1 }])
})

test('phase admission parks an acquire for a token that was never enqueued', async t => {
  const { gate } = await fixture(t)
  assert.deepEqual(await gate.acquire('goal-n/phase-n'), { admitted: false, position: 1 })
  const queued = (await gate.snapshot()).queued
  assert.deepEqual(queued.map(item => ({ token: item.token, attempt: item.attempt })), [{ token: 'goal-n/phase-n', attempt: 1 }])
  // 第二个未入队 token 与已有排队者一起排序，位置是 2 而不是 1
  assert.deepEqual(await gate.acquire('goal-m/phase-m'), { admitted: false, position: 2 })
  // 非法 token 直接拒绝，不会进入队列
  await assert.rejects(gate.acquire('goal n/phase n'), TypeError)
  await assert.rejects(gate.enqueue(''), TypeError)
  assert.equal((await gate.snapshot()).queued.length, 2)
})

test('phase admission heartbeat rejects an unknown lease id without writing state', async t => {
  const { root, gate } = await fixture(t)
  await gate.enqueue('goal-h/phase-h', { goalId: 'goal-h', phaseId: 'phase-h' })
  const leased = await gate.acquire('goal-h/phase-h')
  assert.equal(leased.admitted, true)
  const file = path.join(root, 'phase-admission.json')
  const before = JSON.parse(await fsp.readFile(file, 'utf8'))

  assert.equal(await gate.heartbeat('goal-h/phase-h', 'not-a-lease'), false)
  assert.equal(await gate.heartbeat('other/phase', leased.lease.leaseId), false)
  const unchanged = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.equal(unchanged.revision, before.revision)
  assert.deepEqual(unchanged, before)

  assert.equal(await gate.heartbeat('goal-h/phase-h', leased.lease.leaseId), true)
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).revision, before.revision + 1)
})

test('phase admission requeues a retried release until maxAttempts', async t => {
  const { gate } = await fixture(t)
  await gate.enqueue('goal-r/phase-r', { goalId: 'goal-r', phaseId: 'phase-r' })
  const first = await gate.acquire('goal-r/phase-r')
  assert.equal(first.admitted, true)
  assert.deepEqual(await gate.enqueue('goal-r/phase-r'), { admitted: true, position: 0 })
  await gate.enqueue('goal-other/phase-other', { priority: 5 })

  let lease = first.lease
  for (const attempt of [2, 3]) {
    assert.equal(await gate.release('goal-r/phase-r', lease.leaseId, { retry: true, maxAttempts: 3 }), true)
    const queued = (await gate.snapshot()).queued.find(item => item.token === 'goal-r/phase-r')
    assert.equal(queued.attempt, attempt)
    const next = await gate.acquire('goal-r/phase-r')
    assert.equal(next.admitted, true)
    assert.equal(next.lease.attempt, attempt)
    lease = next.lease
  }

  // attempt 已到 maxAttempts，第三次 retry 不再回队
  assert.equal(await gate.release('goal-r/phase-r', lease.leaseId, { retry: true, maxAttempts: 3 }), true)
  assert.deepEqual((await gate.snapshot()).queued.map(item => item.token), ['goal-other/phase-other'])
  assert.equal(await gate.release('goal-r/phase-r', lease.leaseId), false)
})

test('phase admission fails closed on a corrupt queue and retries transient state-file renames', async t => {
  const { root, gate } = await fixture(t)
  const file = path.join(root, 'phase-admission.json')

  const corruptEntry = JSON.stringify({ version: 1, queue: [{ token: '' }], leases: [] }, null, 2) + '\n'
  await fsp.writeFile(file, corruptEntry)
  await assert.rejects(gate.snapshot(), error => error.name === 'PhaseAdmissionError' && error.code === 'CORRUPT_QUEUE')
  assert.equal(await fsp.readFile(file, 'utf8'), corruptEntry)

  const corruptShape = '{"version":2,"queue":[],"leases":[]}'
  await fsp.writeFile(file, corruptShape)
  await assert.rejects(gate.enqueue('goal-c/phase-c'), error => error.code === 'CORRUPT_QUEUE')
  assert.equal(await fsp.readFile(file, 'utf8'), corruptShape)

  for (const shape of ['null', '{"version":1,"queue":{},"leases":[]}', '{"version":1,"queue":[],"leases":"x"}']) {
    await fsp.writeFile(file, shape)
    await assert.rejects(gate.snapshot(), error => error.code === 'CORRUPT_QUEUE')
    assert.equal(await fsp.readFile(file, 'utf8'), shape)
  }

  // 非法配置在构造时就拒绝，不会退化成默认值
  assert.throws(() => createPhaseAdmission({ file: ' ' }), TypeError)
  assert.throws(() => createPhaseAdmission({ file, capacity: 0 }), TypeError)
  assert.throws(() => createPhaseAdmission({ file, capacity: 1, staleAfterMs: 1_000 }), TypeError)
  assert.throws(() => createPhaseAdmission({ file, capacity: 1, now: 1 }), TypeError)

  const corruptJson = '{"version":1,'
  await fsp.writeFile(file, corruptJson)
  await assert.rejects(gate.enqueue('goal-c/phase-c'), error => error.code === 'CORRUPT_QUEUE')
  assert.equal(await fsp.readFile(file, 'utf8'), corruptJson)

  // 写盘时 rename 遇到 EBUSY 会重试，最终仍然落盘
  await fsp.rm(file, { force: true })
  const rename = fsp.rename
  let failures = 0
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (failures < 2) {
      failures += 1
      const error = new Error('busy')
      error.code = 'EBUSY'
      throw error
    }
    return rename(from, to)
  })
  await gate.enqueue('goal-c/phase-c')
  assert.equal(failures, 2)
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).queue[0].token, 'goal-c/phase-c')

  // rename 持续失败时抛错，临时文件的清理失败也不能盖掉原始错误
  t.mock.method(fsp, 'rename', async () => {
    const error = new Error('denied')
    error.code = 'EPERM'
    throw error
  })
  const unlink = fsp.unlink
  t.mock.method(fsp, 'unlink', async (target, ...rest) => {
    if (String(target).endsWith('.tmp')) {
      const error = new Error('locked')
      error.code = 'EBUSY'
      throw error
    }
    return unlink.call(fsp, target, ...rest)
  })
  await assert.rejects(gate.enqueue('goal-u/phase-u'), error => error.code === 'EPERM')
})

test('phase admission persists a crash takeover discovered during snapshot', async t => {
  const { root, gate } = await fixture(t, { staleAfterMs: 10_000 })
  await gate.enqueue('goal-s/phase-s', { goalId: 'goal-s', phaseId: 'phase-s' })
  const acquired = await gate.acquire('goal-s/phase-s')
  assert.equal(acquired.admitted, true)
  const file = path.join(root, 'phase-admission.json')
  const state = JSON.parse(await fsp.readFile(file, 'utf8'))
  const revision = state.revision
  state.leases[0].pid = 2_147_483_647
  state.leases[0].heartbeatAt = new Date(Date.now() - 60_000).toISOString()
  await fsp.writeFile(file, JSON.stringify(state))

  // snapshot 的 updater 不改状态，回队只发生在 withState 的前置接管里：
  // 落盘只能靠 `before !== JSON.stringify(state)` 兜底，缺了它磁盘仍是死 lease
  const snapshot = await gate.snapshot()
  assert.equal(snapshot.active, 0)
  const persisted = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.deepEqual(persisted.leases, [])
  assert.deepEqual(persisted.queue.map(item => ({ token: item.token, attempt: item.attempt })),
    [{ token: 'goal-s/phase-s', attempt: acquired.lease.attempt + 1 }])
  assert.equal(persisted.revision, revision + 1)
})

test('phase admission remove drops one queued token and reports unknown tokens', async t => {
  const { gate } = await fixture(t)
  assert.equal(gate.capacity, 1)
  assert.equal(await gate.setCapacity(1), 1)
  await assert.rejects(gate.setCapacity(2), TypeError)
  await gate.enqueue('goal-a/phase-a')
  await gate.enqueue('goal-b/phase-b', { priority: 1 })

  assert.equal(await gate.remove('goal-b/phase-b'), true)
  assert.deepEqual((await gate.snapshot()).queued.map(item => item.token), ['goal-a/phase-a'])
  assert.equal(await gate.remove('goal-b/phase-b'), false)
  assert.equal(await gate.remove('never/queued'), false)

  // remove 只清理排队项，不会释放已经持有的 lease
  assert.equal((await gate.acquire('goal-a/phase-a')).admitted, true)
  assert.equal(await gate.remove('goal-a/phase-a'), false)
  assert.equal((await gate.snapshot()).active, 1)
})
