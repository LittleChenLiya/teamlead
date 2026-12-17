import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parseClaudeJson } from '../lib/agent-cli.js'
import { resolveConfig } from '../lib/index.js'
import { createStandaloneRuntime, effectiveWorkerIdentity, looksLikeSecret, resolveStandaloneStateDir, selectWorker } from '../lib/standalone.js'

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-agent-cli.mjs')

function fakePreset() {
  return {
    name: 'fake',
    command: process.execPath,
    args: [fixture],
    stdin: true,
    shellOnWindows: false,
    parse: parseClaudeJson,
  }
}

test('a goal runs to a report without a host', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'teamlead-state-'))
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'teamlead-work-'))
  try {
    const runtime = await createStandaloneRuntime({
      config: resolveConfig({}),
      stateDir,
      cwd: workspace,
      preset: fakePreset(),
    }).init()
    const started = await runtime.start('写一份说明')
    const finished = await runtime.status(started.id, 60)
    assert.equal(finished.status, 'completed', finished.error ?? '')
    const report = await runtime.report(started.id)
    assert.match(report ?? '', /子任务/)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the state directory defaults under the user home, not the host', () => {
  assert.ok(resolveStandaloneStateDir('', { TEAMLEAD_STATE_DIR: '' }).endsWith(path.join('.teamlead', 'state')))
  assert.equal(resolveStandaloneStateDir('D:/tmp/x', {}), path.resolve('D:/tmp/x'))
})

test('the recorded identity is the one the backend resolution produces', () => {
  // Order: backend → TEAMLEAD_AGENT → TEAMLEAD_AGENT_COMMAND → claude.
  assert.deepEqual(
    effectiveWorkerIdentity({ env: {} }),
    { backend: 'claude', agentCommand: null },
  )
  assert.deepEqual(
    effectiveWorkerIdentity({ env: { TEAMLEAD_AGENT: 'opencode' } }),
    { backend: 'opencode', agentCommand: null },
  )
  assert.deepEqual(
    effectiveWorkerIdentity({ backend: 'codex', env: { TEAMLEAD_AGENT: 'opencode' } }),
    { backend: 'codex', agentCommand: null },
    'an explicit backend wins over the env var',
  )
  assert.deepEqual(
    effectiveWorkerIdentity({ env: { TEAMLEAD_AGENT_COMMAND: 'my-agent --headless' } }),
    { backend: null, agentCommand: 'my-agent --headless' },
  )
})

test('an explicit flag replaces the recorded backend across fields, and says so', () => {
  const notes = []
  const saved = { backend: null, agentCommand: 'old-agent --fast', cwd: '/tmp/w' }
  const byBackend = selectWorker({
    explicit: { backend: 'codex' },
    saved,
    env: {},
    log: message => notes.push(message),
  })
  assert.equal(byBackend.backend, 'codex')
  assert.equal(byBackend.agentCommand, null, 'the recorded command must not silently win')
  assert.match(notes.join('\n'), /--backend codex 覆盖了运行记录里的自定义 agent 命令/u)

  const byCommand = selectWorker({
    explicit: { agentCommand: 'new-agent' },
    saved: { backend: 'claude' },
    env: {},
    log: message => notes.push(message),
  })
  assert.equal(byCommand.agentCommand, 'new-agent')
  assert.equal(byCommand.backend, null)
  assert.match(notes.join('\n'), /--agent-command 覆盖了运行记录里的后端 claude/u)
})

test('a recorded command that looks like a key is demanded again instead of guessed', () => {
  assert.throws(
    () => selectWorker({
      explicit: {},
      saved: { agentCommand: null, agentCommandSecret: true },
      env: {},
      runId: 'run-1',
    }),
    error => error.code === 'agent-command-required' && /run-1/u.test(error.message),
  )
  // A finished run only needs its answer read back; no secret is required.
  assert.equal(selectWorker({
    explicit: {},
    saved: { agentCommand: null, agentCommandSecret: true },
    env: {},
    runId: 'run-1',
    finished: true,
  }).agentCommand, null)
})

test('secret shapes are recognised conservatively', () => {
  // Built from parts so this file itself holds no credential-shaped literal.
  const apiKey = ['sk-', 'test1234567890abcdef'].join('')
  const githubToken = ['ghp', '_', 'abcdefghijklmnopqrstuvwxyz0123'].join('')
  const awsKey = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('')
  assert.equal(looksLikeSecret(`agent --token ${apiKey}`), true)
  assert.equal(looksLikeSecret(`agent --token ${githubToken}`), true)
  assert.equal(looksLikeSecret(`agent --token ${awsKey}`), true)
  assert.equal(looksLikeSecret('agent --model gpt-4'), false)
  assert.equal(looksLikeSecret(''), false)
})
