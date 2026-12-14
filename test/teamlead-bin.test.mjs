import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parseAgentOutput } from '../lib/agent-cli.js'

/**
 * The published entry points, driven as a user or an editor would drive them.
 *
 * `lib/` is covered with injected fakes elsewhere; these tests start the real
 * `bin/` files, so the argument parsing, runtime wiring and stdio transport are
 * exercised too. The child backend is `test/fixtures/fake-agent-cli.mjs` passed
 * through `--agent-command`, which is the same path a real CLI takes.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixture = path.join(root, 'test', 'fixtures', 'fake-agent-cli.mjs')
const agentCommand = `"${process.execPath}" "${fixture}"`

function startBin(script, args, { input = null, timeoutMs = 90_000, env = process.env } = {}) {
  const child = spawn(process.execPath, [path.join(root, 'bin', script), ...args], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
  if (input !== null) child.stdin.end(input)
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${script} did not finish in ${timeoutMs}ms\nstderr: ${stderr}`))
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
  return { child, done }
}

async function tempDirs(t) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'teamlead-bin-state-'))
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'teamlead-bin-work-'))
  t.after(async () => {
    // A killed process can leave a grandchild holding the workspace as its
    // working directory; Windows refuses to remove a locked directory, so give
    // that child a moment to exit.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await rm(stateDir, { recursive: true, force: true })
        await rm(workspace, { recursive: true, force: true })
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, 300))
      }
    }
  })
  return { stateDir, workspace }
}

test('teamlead --version, -v and version print the package version', async () => {
  const { readFile } = await import('node:fs/promises')
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  for (const args of [['--version'], ['-v'], ['version']]) {
    const result = await startBin('teamlead.js', args).done
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim(), pkg.version)
  }
})

test('teamlead runs a goal and a second process reads the report back', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--json',
  ])
  const { code, stdout, stderr } = await first.done
  assert.equal(code, 0, stderr)
  const run = JSON.parse(stdout)
  assert.equal(run.status, 'completed', run.error ?? '')
  assert.equal(run.goal, '写一份说明')

  // A fresh process reads the same state directory: this is the "kill it and
  // come back later" path in the README.
  const second = startBin('teamlead.js', ['report', run.id, '--state-dir', stateDir])
  const report = await second.done
  assert.equal(report.code, 0, report.stderr)
  assert.match(report.stdout, /子任务已经执行/u)
})

test('teamlead demo starts the built-in read-only run and links the project', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const result = await startBin('teamlead.js', [
    'demo',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
  ], { env: { ...process.env, TEAMLEAD_TIPS: '1', TEAMLEAD_LANG: 'en-US' } }).done
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /已开始 \d{8}T\d{6}-[a-z0-9]+/)
  assert.match(result.stdout, /子任务已经执行/u)
  assert.match(result.stdout, /https:\/\/github\.com\/LittleChenLiya\/teamlead/)

  // The ask is once per state directory, not once per run.
  const again = await startBin('teamlead.js', [
    'demo',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
  ], { env: { ...process.env, TEAMLEAD_TIPS: '1', TEAMLEAD_LANG: 'en-US' } }).done
  assert.equal(again.code, 0, again.stderr)
  assert.doesNotMatch(again.stdout, /star helps/)
})

test('doctor asks once for a star in a forced tip environment', async t => {
  const { stateDir } = await tempDirs(t)
  const env = { ...process.env, TEAMLEAD_TIPS: '1', TEAMLEAD_LANG: 'en-US' }
  const first = await startBin('teamlead.js', ['doctor', '--state-dir', stateDir], { env }).done
  assert.equal(first.code, 0, first.stderr)
  assert.match(first.stdout, /star helps/)
  const second = await startBin('teamlead.js', ['doctor', '--state-dir', stateDir], { env }).done
  assert.equal(second.code, 0, second.stderr)
  assert.doesNotMatch(second.stdout, /star helps/)
})

test('teamlead-mcp answers a session and finishes a run over stdio', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const input = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'teamlead_run', arguments: { goal: '写一份说明', waitSeconds: 120 } },
    }),
  ].join('\n') + '\n'

  const { done } = startBin('teamlead-mcp.js', [
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
  ], { input })
  const { code, stdout, stderr } = await done
  assert.equal(code, 0, stderr)
  const messages = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line))

  const initialized = messages.find(message => message.id === 1)
  assert.equal(initialized.result.serverInfo.name, 'teamlead')
  assert.deepEqual(messages.filter(message => message.id === null), [],
    'notifications must not be answered')

  const call = messages.find(message => message.id === 2)
  assert.ok(call?.result, `no tool result: ${stdout}\nstderr: ${stderr}`)
  assert.equal(call.result.isError, undefined)
  assert.match(call.result.content[0].text, /子任务已经执行/u)
  assert.equal(call.result.structuredContent.run.status, 'completed')
})

test('a run left behind by a dead process is adopted by resume', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  // The first process gets a backend that never answers, so it is still
  // running when the process is killed.
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '300',
    '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  await new Promise(resolve => setTimeout(resolve, 1500))
  first.child.kill()
  await first.done.catch(() => {})

  const listed = await startBin('teamlead.js', ['list', '--state-dir', stateDir, '--json']).done
  assert.equal(listed.code, 0, listed.stderr)
  const runs = JSON.parse(listed.stdout)
  assert.ok(runs.length > 0, 'the interrupted run must still be listed')
  const id = runs[0].id

  // A different pid, the same state directory: this is the "kill it and pick
  // it up tomorrow" path, and it needs the session id to be stable.
  const resumed = await startBin('teamlead.js', [
    'resume', id,
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--json',
  ]).done
  assert.equal(resumed.code, 0, resumed.stderr)
  const run = JSON.parse(resumed.stdout)
  assert.equal(run.status, 'completed', run.error ?? '')
})

test('--agent-env is collected, and a malformed pair stops the CLI with exit 2', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')
  const options = parseArgs(['run', '目标', '--agent-env', 'A=1', '--agent-env', 'B=2'])
  assert.deepEqual(options.agentEnv, ['A=1', 'B=2'])

  const done = await startBin('teamlead.js', ['run', '目标', '--agent-env', 'BROKEN']).done
  assert.equal(done.code, 2, done.stderr)
  assert.match(done.stderr, /KEY=VALUE/u)
})

test('preflight classifies the failures a user can fix, and ignores noise', async () => {
  const { classifyWorkerFailure } = await import('../bin/teamlead.js')
  assert.equal(classifyWorkerFailure('API error: 502 Upstream access forbidden').kind, 'gateway')
  assert.equal(classifyWorkerFailure('Error: 401 Unauthorized').kind, 'auth')
  assert.equal(classifyWorkerFailure('Free usage limit reached').kind, 'quota')
  assert.equal(classifyWorkerFailure('spawn codex ENOENT').kind, 'missing')
  assert.equal(classifyWorkerFailure('a normal answer'), null)
  assert.equal(classifyWorkerFailure(''), null)
})

test('preflight passes a working backend and stops one that rejects the credential', async () => {
  const { preflightWorker } = await import('../bin/teamlead.js')
  const working = await preflightWorker({
    preset: {
      name: 'fake-ok',
      command: `"${process.execPath}" "${fixture}"`,
      args: [],
      stdin: true,
      shell: true,
      shellOnWindows: true,
      appendStdinArg: false,
      parse: parseAgentOutput,
    },
    cwd: root,
    env: { ...process.env, TEAMLEAD_AGENT_COMMAND: '' },
  })
  assert.equal(working.ok, true, JSON.stringify(working))

  const rejected = await preflightWorker({
    preset: {
      name: 'fake-reject',
      command: `"${process.execPath}" -e "console.error('401 Unauthorized');process.exit(1)"`,
      args: [],
      stdin: true,
      shell: true,
      shellOnWindows: true,
      appendStdinArg: false,
      parse: () => ({ text: '', usage: null, isError: true }),
    },
    cwd: root,
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.kind, 'auth')
  assert.match(rejected.hint, /doctor|登录/u)
})

test('--no-preflight is parsed, and preflight is on by default', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')
  assert.equal(parseArgs(['run', '目标']).preflight, true)
  assert.equal(parseArgs(['run', '目标', '--no-preflight']).preflight, false)
})

test('a quick subtask answer is printed before the merged report', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const { done } = startBin('teamlead.js', [
    'run', '两个问题',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
  ], { env: { ...process.env, FAKE_PLAN_QUICK: '1' } })
  const { code, stdout, stderr } = await done
  assert.equal(code, 0, stderr)
  const early = stdout.indexOf('快速答复：已经完成。')
  assert.ok(early >= 0, `no early answer in:\n${stdout}`)
  assert.match(stdout, /早期答复/u)
  const report = stdout.indexOf('合并结果：子任务已经执行。')
  assert.ok(report > early, 'the merged report must come after the early answer')
})

test('an unknown flag stops the MCP entry point with a usage message on stderr', async () => {
  const { done } = startBin('teamlead-mcp.js', ['--nope', 'x'], { input: '' })
  const { code, stdout, stderr } = await done
  assert.equal(code, 2)
  assert.equal(stdout, '', 'stdout belongs to JSON-RPC and must stay empty')
  assert.match(stderr, /未知参数/u)
})

test('demo --replay finishes a whole run with no agent CLI installed', { timeout: 120_000 }, async t => {
  const { stateDir, workspace } = await tempDirs(t)
  // No --agent-command and no backend on PATH: this is the machine a new user
  // has before installing anything.
  const result = await startBin('teamlead.js', [
    'demo', '--replay',
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--html', path.join(workspace, 'report.html'),
  ], {
    env: { ...process.env, TEAMLEAD_LANG: 'zh-CN', TEAMLEAD_NO_TIPS: '1', PATH: '/nonexistent' },
  }).done
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /演示目录/u)
  assert.match(result.stdout, /3\/3 子任务完成/u)
  assert.match(result.stdout, /没有调用任何模型/u)

  const runs = (await readdir(path.join(stateDir, 'runs'))).filter(name => name.endsWith('.json'))
  assert.equal(runs.length, 1)
  const run = JSON.parse(await readFile(path.join(stateDir, 'runs', runs[0]), 'utf8'))
  assert.equal(run.status, 'completed')
  assert.equal(run.origin?.kind, 'replay')
  // Every line went through the independent reviewer, and the declared HTML
  // page was really written and really checked.
  assert.deepEqual(run.subtasks.map(item => item.review?.status), ['pass', 'pass', 'pass'])
  assert.equal(run.subtasks[2].deliverableCheck.verified, 1)

  const page = await readFile(path.join(workspace, 'deliverables', 'demo.html'), 'utf8')
  assert.match(page, /^<!DOCTYPE html>/)
  const report = await readFile(path.join(workspace, 'report.html'), 'utf8')
  assert.match(report, /<html/u)
})

test('sessions lists every run with its status and the next command', { timeout: 120_000 }, async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const first = await startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--json',
  ]).done
  assert.equal(first.code, 0, first.stderr)
  const run = JSON.parse(first.stdout)

  const listed = await startBin('teamlead.js', ['sessions', '--state-dir', stateDir]).done
  assert.equal(listed.code, 0, listed.stderr)
  assert.match(listed.stdout, new RegExp(run.id))
  assert.match(listed.stdout, /completed/u)
  assert.match(listed.stdout, /条运行/u)

  const json = await startBin('teamlead.js', ['sessions', '--state-dir', stateDir, '--json']).done
  assert.equal(json.code, 0, json.stderr)
  const parsed = JSON.parse(json.stdout)
  assert.equal(parsed.sessions.length, 1)
  assert.equal(parsed.sessions[0].id, run.id)
  assert.equal(parsed.sessions[0].done, parsed.sessions[0].total)
})

test('answer records the decision a run is waiting on', { timeout: 120_000 }, async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const env = { ...process.env, FAKE_PLAN_MODE: 'multi', FAKE_ATTENTION: '1' }
  const first = await startBin('teamlead.js', [
    'run', '整理资料并起草说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--json',
  ], { env }).done
  assert.equal(first.code, 0, first.stderr)
  const run = JSON.parse(first.stdout)
  assert.ok(run.attention.items.length > 0, 'the fixture asks one question per child')

  const listed = await startBin('teamlead.js', ['sessions', '--state-dir', stateDir]).done
  assert.match(listed.stdout, /等你处理/u)
  assert.match(listed.stdout, /teamlead answer/u)

  const answered = await startBin('teamlead.js', [
    'answer', run.id, '方案 A',
    '--attention', 'q3',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
  ], { env }).done
  assert.equal(answered.code, 0, answered.stderr)
  assert.match(answered.stderr, /已回答 q3/u)

  const stored = JSON.parse(await readFile(path.join(stateDir, 'runs', `${run.id}.json`), 'utf8'))
  // The answer is durable in the run's own record. The reopen rebuilds the
  // question list, so the decision is asserted where it is kept, not by
  // re-reading an item id that the new aggregation replaced.
  const decision = (stored.followups ?? []).find(entry => entry.kind === 'answer' && entry.attentionId === 'q3')
  assert.ok(decision, `no recorded answer in ${JSON.stringify(stored.followups ?? [])}`)
  assert.match(decision.text, /方案 A/u)
  assert.ok(decision.appliedAt || decision.at)
})

test('flow and roles work without a backend or a run', async () => {
  const flows = await startBin('teamlead.js', ['flow', '--state-dir', path.join(os.tmpdir(), `no-such-${Date.now()}`)]).done
  assert.equal(flows.code, 0, flows.stderr)
  assert.match(flows.stdout, /bugfix-verify/u)
  assert.match(flows.stdout, /review-fix/u)

  const shown = await startBin('teamlead.js', ['flow', 'show', 'bugfix-verify']).done
  assert.equal(shown.code, 0, shown.stderr)
  assert.match(shown.stdout, /parameters/u)
  assert.match(shown.stdout, /\{\{symptom\}\}/u)

  const roles = await startBin('teamlead.js', ['roles']).done
  assert.equal(roles.code, 0, roles.stderr)
  assert.match(roles.stdout, /复核员/u)
  assert.match(roles.stdout, /reviewer/u)
})
