import assert from 'node:assert/strict'
import test from 'node:test'

import {
  backendHint,
  classifyWorkerFailure,
  formatPreflightFailure,
  hasCustomAgentCommand,
  preflightReplyValid,
  preflightWorker,
} from '../lib/worker-preflight.js'

function probeAgent(result, calls = []) {
  return {
    async spawnChild(spec) {
      calls.push(spec)
      return {
        result: Promise.resolve(result),
        async dispose() {},
      }
    },
  }
}

test('classifyWorkerFailure separates actionable causes and ignores unknown text', () => {
  assert.equal(classifyWorkerFailure('spawn codex ENOENT').kind, 'missing')
  assert.equal(classifyWorkerFailure('API error: 502 Upstream access forbidden').kind, 'gateway')
  assert.equal(classifyWorkerFailure('Error: 401 Unauthorized').kind, 'auth')
  assert.equal(classifyWorkerFailure('Free usage limit reached').kind, 'quota')
  assert.equal(classifyWorkerFailure('a normal answer'), null)
  assert.equal(classifyWorkerFailure(''), null)
  assert.equal(classifyWorkerFailure(null), null)
})

test('preflightWorker passes a completed probe and disposes the child', async () => {
  let disposed = 0
  const calls = []
  const agent = {
    async spawnChild(spec) {
      calls.push(spec)
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: '{"ok":true}' }],
          diagnostic: '',
        }),
        async dispose() { disposed += 1 },
      }
    },
  }
  const verdict = await preflightWorker({ agent })
  assert.deepEqual(verdict, { ok: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].label, 'preflight')
  assert.equal(disposed, 1)
})

test('preflight accepts only the small JSON contract and treats prose as a warning', async () => {
  assert.equal(preflightReplyValid('{"ok":true}'), true)
  assert.equal(preflightReplyValid('```json\n{"ok":true}\n```'), true)
  assert.equal(preflightReplyValid('OK'), false)
  assert.equal(preflightReplyValid('{"ok":false}'), false)
  const verdict = await preflightWorker({
    agent: probeAgent({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] }),
  })
  assert.equal(verdict.ok, null)
  assert.equal(verdict.kind, 'format')
  assert.match(verdict.diagnostic, /OK/u)
})

test('preflightWorker returns the backend hint for a known failure', async () => {
  const verdict = await preflightWorker({
    backend: 'codex',
    agent: probeAgent({ stopReason: 'failed', diagnostic: '502 Bad Gateway' }),
  })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.kind, 'gateway')
  assert.match(verdict.hint, /Codex\+\+/u)
  assert.match(formatPreflightFailure(verdict), /启动前检查未通过/u)
  assert.match(formatPreflightFailure(verdict), /502 Bad Gateway/u)
})

test('preflightWorker never blocks on an unrecognised failure', async () => {
  const verdict = await preflightWorker({
    agent: probeAgent({ stopReason: 'timeout', diagnostic: 'something odd happened' }),
  })
  assert.equal(verdict.ok, null)
  assert.equal(verdict.diagnostic, 'something odd happened')
  assert.equal(formatPreflightFailure(verdict), '')
})

test('env-only custom commands skip named-backend probing, but an explicit backend wins', () => {
  assert.equal(hasCustomAgentCommand({ env: { TEAMLEAD_AGENT_COMMAND: 'my-agent' } }), true)
  assert.equal(hasCustomAgentCommand({
    backend: 'codex', env: { TEAMLEAD_AGENT_COMMAND: 'my-agent' },
  }), false)
  assert.equal(hasCustomAgentCommand({ env: { TEAMLEAD_AGENT: 'opencode' } }), false)
  assert.equal(hasCustomAgentCommand({ env: {} }), false)
  assert.equal(hasCustomAgentCommand({ agentCommand: 'my-agent', env: {} }), true)
})

test('a spawn rejection is reported as a missing worker instead of escaping', async () => {
  const verdict = await preflightWorker({
    backend: 'codex',
    agent: { async spawnChild() { throw new Error('spawn EACCES') } },
  })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.kind, 'missing')
  assert.match(verdict.reason, /EACCES/u)
  assert.match(verdict.hint, /Codex\+\+/u)
})

test('an unknown backend is a missing command, with a generic next step', async () => {
  const verdict = await preflightWorker({ backend: 'not-a-real-backend' })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.kind, 'missing')
  assert.match(backendHint('not-a-real-backend'), /doctor/u)
})
