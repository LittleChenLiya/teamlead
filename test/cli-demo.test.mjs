import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'bin', 'teamlead.js')

function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, NO_COLOR: '1' },
  })
}

test('demo is advertised and rejects an accidental extra goal', () => {
  const help = run('--help')
  assert.equal(help.status, 0)
  assert.match(help.stdout, /teamlead demo/)

  const extra = run('demo', 'unexpected goal')
  assert.equal(extra.status, 2)
  assert.match(extra.stderr, /demo 不接受目标参数/)
})

test('demo passes a localized read-only goal into a run without a preflight', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')
  const previous = process.env.TEAMLEAD_LANG
  process.env.TEAMLEAD_LANG = 'zh-CN'
  const options = parseArgs(['demo', '--no-preflight', '--wait', '0'])
  assert.equal(options.command, 'demo')
  assert.equal(options.preflight, false)
  assert.equal(options.waitSeconds, 0)
  assert.match(options.goal, /不要改任何文件/)
  assert.match(options.goal, /发布流程/)

  process.env.TEAMLEAD_LANG = 'en-US'
  try {
    const english = parseArgs(['demo'])
    assert.match(english.goal, /do not modify any files/)
    assert.doesNotMatch(english.goal, /不要改任何文件/)
  } finally {
    if (previous === undefined) delete process.env.TEAMLEAD_LANG
    else process.env.TEAMLEAD_LANG = previous
  }
})

test('demo can be forced into the replay, and replay stays a demo-only flag', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')
  const options = parseArgs(['demo', '--replay', '--reviewer', '--html', 'out.html', '--im', 'https://example.com/hook'])
  assert.equal(options.replay, true)
  assert.equal(options.reviewer, true)
  assert.equal(options.html, 'out.html')
  assert.equal(options.im, 'https://example.com/hook')

  // A run that replays instead of working would look like success while doing
  // nothing, so the flag is refused everywhere else.
  const run = spawnSync(process.execPath, [cli, 'run', '写一份说明', '--replay'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, NO_COLOR: '1' },
  })
  assert.equal(run.status, 2)
  assert.match(run.stderr, /--replay 只用于 demo/)
})

test('the new commands parse their arguments', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')

  const flow = parseArgs(['run', '--flow', 'bugfix-verify', '--set', 'symptom=x', '--set', 'scope=y'])
  assert.equal(flow.flow, 'bugfix-verify')
  assert.deepEqual(flow.sets, ['symptom=x', 'scope=y'])

  const show = parseArgs(['flow', 'show', 'bugfix-verify'])
  assert.equal(show.command, 'flow')
  assert.equal(show.flowAction, 'show')
  assert.equal(show.flowId, 'bugfix-verify')

  const answer = parseArgs(['answer', 'run-1', '用方案 A', '--attention', 'q2'])
  assert.equal(answer.runId, 'run-1')
  assert.equal(answer.answerText, '用方案 A')
  assert.equal(answer.attention, 'q2')

  assert.equal(parseArgs(['sessions']).command, 'sessions')
  assert.equal(parseArgs(['roles']).command, 'roles')
  assert.equal(parseArgs(['report', 'run-1', '--html', 'a.html']).html, 'a.html')
})

test('a parameter or flag used out of place stops with a usage message', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')
  // The answer text is a required positional; parsing keeps it empty and the
  // command refuses it, so the message can name what to type.
  assert.equal(parseArgs(['answer', 'run-1']).answerText, '')

  const cases = [
    [['sessions', '--set', 'a=b'], /--set 是 --flow 的参数/u],
    [['list', '--im', 'https://example.com/hook'], /--im 只用于/u],
    [['sessions', '--html', 'a.html'], /--html 只用于/u],
    [['answer', 'run-1'], /answer 需要答复内容/u],
  ]
  for (const [args, pattern] of cases) {
    const result = run(...args)
    assert.equal(result.status, 2, `${args.join(' ')} should be a usage error`)
    assert.match(result.stderr, pattern)
  }
})

test('a flow template missing a parameter names the flag to add', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'teamlead-flow-'))
  try {
    const result = run('run', '--flow', 'bugfix-verify', '--set', 'symptom=x', '--state-dir', stateDir)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /missing required parameter/u)
    assert.match(result.stderr, /--set scope=…/u)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})
