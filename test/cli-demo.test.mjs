import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
