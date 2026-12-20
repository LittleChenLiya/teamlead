import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parseAgentOutput } from '../lib/agent-cli.js'
import { killTree } from './helpers/kill-tree.mjs'
import { removeTree } from './helpers/remove-tree.mjs'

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

test('SIGINT to the CLI process group takes the agent down with it', {
  skip: process.platform === 'win32' ? 'POSIX process groups are what this exercises' : false,
  timeout: 60_000,
}, async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const heartbeat = path.join(workspace, 'heartbeat.log')
  const sizeOf = () => readFile(heartbeat).then(buffer => buffer.length, () => 0)
  // Ctrl+C reaches the foreground process group, and the CLI is detached here so
  // this process can signal exactly that group. The fake agent ignores the
  // polite signals, so only the CLI can take it down: on a build without the
  // handler the agent survives the interrupt.
  const child = spawn(process.execPath, [
    path.join(root, 'bin', 'teamlead.js'), 'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--no-preflight',
    '--wait', '300',
  ], {
    cwd: root,
    env: {
      ...process.env,
      FAKE_AGENT_HANG_MS: '120000',
      FAKE_AGENT_HEARTBEAT_FILE: heartbeat,
      FAKE_AGENT_IGNORE_SIGNALS: '1',
    },
    detached: true,
    stdio: 'ignore',
  })
  t.after(() => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // Already gone, or the group never existed.
    }
  })
  const started = Date.now()
  while (await sizeOf() === 0 && Date.now() - started < 30_000) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.ok(await sizeOf() > 0, 'the fake agent never started writing its heartbeat')

  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
  process.kill(-child.pid, 'SIGINT')
  const { code, signal } = await closed
  assert.equal(code, 130)
  assert.equal(signal, null)
  await new Promise(resolve => setTimeout(resolve, 300))
  const atInterrupt = await sizeOf()
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(await sizeOf(), atInterrupt, 'the agent kept writing after the CLI was interrupted')
})

test('teamlead cancel stops the live run and its worker process tree', {
  skip: process.platform === 'win32' ? 'POSIX process groups are what this exercises' : false,
  timeout: 60_000,
}, async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const heartbeat = path.join(workspace, 'heartbeat.log')
  const sizeOf = () => readFile(heartbeat).then(buffer => buffer.length, () => 0)
  // The agent ignores SIGTERM and would run for two minutes on its own, so the
  // heartbeat stopping is the cancel's doing, not a natural exit.
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--no-preflight',
    '--wait', '300',
    '--json',
  ], {
    env: {
      ...process.env,
      FAKE_AGENT_HANG_MS: '120000',
      FAKE_AGENT_HEARTBEAT_FILE: heartbeat,
      FAKE_AGENT_IGNORE_SIGNALS: '1',
    },
  })
  const exited = new Promise(resolve => first.child.once('exit', (code, signal) => resolve({ code, signal })))
  const record = await waitForRunRecord(stateDir)
  const started = Date.now()
  while (await sizeOf() === 0 && Date.now() - started < 30_000) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.ok(await sizeOf() > 0, 'the fake agent never started writing its heartbeat')

  const cancelled = await startBin('teamlead.js', ['cancel', record.id, '--state-dir', stateDir]).done
  assert.equal(cancelled.code, 0, cancelled.stderr)

  // The run exits 130, and the agent's heartbeat must stop without waiting for
  // its own two-minute hang to end.
  const { code } = await exited
  assert.equal(code, 130)
  const deadline = Date.now() + 8000
  let previous = await sizeOf()
  let stableSince = Date.now()
  let stopped = false
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
    const size = await sizeOf()
    if (size !== previous) {
      previous = size
      stableSince = Date.now()
    } else if (Date.now() - stableSince >= 400) {
      stopped = true
      break
    }
  }
  assert.ok(stopped, 'the agent kept writing after teamlead cancel returned')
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

test('run refuses a missing --cwd before it writes a run record', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const missing = path.join(workspace, 'not-here')
  const result = await startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', missing,
    '--no-preflight',
  ]).done
  // A usage mistake exits 2 like the other argument errors, and the state
  // directory stays untouched: an unusable run must not leave a failed record
  // that blames the planner.
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /工作目录 .* 不存在/u)
  assert.deepEqual(await readdir(stateDir), [])
})

test('run and demo refuse a --cwd that is a file', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const file = path.join(workspace, 'notes.txt')
  await writeFile(file, 'not a directory\n')
  for (const args of [
    ['run', '写一份说明'],
    ['demo'],
  ]) {
    const result = await startBin('teamlead.js', [
      ...args,
      '--agent-command', agentCommand,
      '--state-dir', stateDir,
      '--cwd', file,
      '--no-preflight',
    ]).done
    assert.equal(result.code, 2, `${args[0]}: ${result.stderr}`)
    assert.match(result.stderr, /不是目录/u, args[0])
  }
  // demo validates too: no run record may be created for an unusable workspace.
  assert.deepEqual(await readdir(stateDir), [])
})

test('demo refuses a missing --cwd before it writes a run record', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const result = await startBin('teamlead.js', [
    'demo',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', path.join(workspace, 'gone'),
    '--no-preflight',
  ]).done
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /工作目录 .* 不存在/u)
  assert.deepEqual(await readdir(stateDir), [])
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
  await killTree(first.child)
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

/** Wait until the first run state file exists, then return that record. */
async function waitForRunRecord(stateDir, timeoutMs = 20_000) {
  const dir = path.join(stateDir, 'runs')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const names = await readdir(dir).catch(() => [])
    const file = names.find(name => /^[0-9A-Za-z][0-9A-Za-z-]{3,63}\.json$/u.test(name))
    if (file) return JSON.parse(await readFile(path.join(dir, file), 'utf8'))
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`no run state file appeared under ${dir}`)
}

test('a bare resume rebuilds the backend the run recorded, without repeating flags', async t => {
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
  const record = await waitForRunRecord(stateDir)
  await killTree(first.child)
  await first.done.catch(() => {})

  // The backend and the workspace are recorded, so the resume does not have to
  // guess `claude` from PATH.
  assert.equal(record.worker.agentCommand, agentCommand)
  assert.equal(record.worker.cwd, workspace)

  const resumed = await startBin('teamlead.js', [
    'resume', record.id,
    '--state-dir', stateDir,
    '--wait', '120',
    '--json',
  ]).done
  assert.equal(resumed.code, 0, resumed.stderr)
  const run = JSON.parse(resumed.stdout)
  assert.equal(run.status, 'completed', run.error ?? '')

  // An explicit flag still wins, and says so: a different backend can answer
  // unlike the one the plan was made for.
  const overridden = await startBin('teamlead.js', [
    'resume', record.id,
    '--agent-command', `${agentCommand} --note overridden`,
    '--state-dir', stateDir,
    '--wait', '0',
    '--json',
  ]).done
  assert.equal(overridden.code, 0, overridden.stderr)
  assert.match(overridden.stderr, /覆盖了运行记录里的自定义命令/u)
})

test('the backend resolved from TEAMLEAD_AGENT_COMMAND is recorded and reused in a clean shell', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '300',
    '--json',
  ], {
    env: { ...process.env, TEAMLEAD_AGENT_COMMAND: agentCommand, FAKE_AGENT_HANG_MS: '3000' },
  })
  const record = await waitForRunRecord(stateDir)
  await killTree(first.child)
  await first.done.catch(() => {})

  // The env var is not a flag, so recording only the flag value would leave
  // this null — and the resume below would fall back to an uninstalled claude.
  assert.equal(record.worker.backend, null)
  assert.equal(record.worker.agentCommand, agentCommand, 'the env-resolved command must be recorded')

  const env = { ...process.env }
  delete env.TEAMLEAD_AGENT_COMMAND
  delete env.TEAMLEAD_AGENT
  const resumed = await startBin('teamlead.js', [
    'resume', record.id, '--state-dir', stateDir, '--wait', '120', '--json',
  ], { env }).done
  assert.equal(resumed.code, 0, resumed.stderr)
  assert.equal(JSON.parse(resumed.stdout).status, 'completed')
})

test('an explicit --backend replaces a recorded custom command and says so', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '300',
    '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  const record = await waitForRunRecord(stateDir)
  await killTree(first.child)
  await first.done.catch(() => {})

  // An empty PATH makes `claude` unresolvable on every machine, so this does not
  // depend on what the test host happens to have installed.
  const emptyBin = await mkdtemp(path.join(os.tmpdir(), 'teamlead-empty-path-'))
  t.after(() => rm(emptyBin, { recursive: true, force: true }))
  const overridden = await startBin('teamlead.js', [
    'resume', record.id,
    '--backend', 'claude',
    '--no-preflight',
    '--state-dir', stateDir,
    '--wait', '120',
    '--json',
  ], { env: { ...process.env, PATH: emptyBin } }).done
  assert.equal(overridden.code, 1, overridden.stderr)
  assert.match(overridden.stderr, /--backend claude 覆盖了运行记录里的自定义 agent 命令/u)

  // The recorded fake command would have completed; a run that does not proves
  // `--backend` really replaced it instead of being silently ignored.
  const status = await startBin('teamlead.js', ['status', record.id, '--state-dir', stateDir, '--json']).done
  assert.notEqual(JSON.parse(status.stdout).status, 'completed')
})

test('a damaged state file is reported as unreadable, not as a missing run', async t => {
  const { stateDir } = await tempDirs(t)
  const runs = path.join(stateDir, 'runs')
  await mkdir(runs, { recursive: true })
  const id = '20261217T010101-abcd'
  await writeFile(path.join(runs, `${id}.json`), '{not json', 'utf8')

  const result = await startBin('teamlead.js', ['resume', id, '--state-dir', stateDir]).done
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /不是合法 JSON/u)
  assert.doesNotMatch(result.stderr, /没有找到运行/u)
  assert.doesNotMatch(result.stderr, /^\s+at /mu)
  // The original is kept; the message names it so the user can look at it.
  assert.match(result.stderr, /\.corrupt-/u)
  const names = await readdir(runs)
  assert.ok(names.some(name => name.includes('.corrupt-')), names.join(','))
})

test('a command that looks like it carries a key is not persisted, and resume asks for it again', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  // Built from parts so this file itself holds no credential-shaped literal.
  const fakeKey = ['sk-', 'test1234567890abcdef'].join('')
  const secretCommand = `${agentCommand} --api-key ${fakeKey}`
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', secretCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '300',
    '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  const record = await waitForRunRecord(stateDir)
  await killTree(first.child)
  await first.done.catch(() => {})

  assert.equal(record.worker.agentCommand, null, 'the command must not be stored')
  assert.equal(record.worker.agentCommandSecret, true)
  const raw = await readFile(path.join(stateDir, 'runs', `${record.id}.json`), 'utf8')
  assert.equal(raw.includes(fakeKey), false)

  const resumed = await startBin('teamlead.js', [
    'resume', record.id, '--state-dir', stateDir, '--wait', '0',
  ]).done
  assert.equal(resumed.code, 1, resumed.stderr)
  assert.match(resumed.stderr, /看起来含密钥/u)
  assert.match(resumed.stderr, /--agent-command/u)
  assert.doesNotMatch(resumed.stderr, /^\s+at /mu)
})

test('a resume says which --agent-env values it needs, and never stores their values', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const secret = 'teamlead-test-secret-value'
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--agent-env', `TEAMLEAD_TEST_TOKEN=${secret}`,
    '--wait', '300',
    '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  const record = await waitForRunRecord(stateDir)
  await killTree(first.child)
  await first.done.catch(() => {})

  const raw = await readFile(path.join(stateDir, 'runs', `${record.id}.json`), 'utf8')
  assert.equal(raw.includes(secret), false, 'a credential must not be persisted in the run record')
  assert.deepEqual(record.worker.envKeys, ['TEAMLEAD_TEST_TOKEN'], 'the names are recorded, not the values')

  // The resume process does not carry the variable, so it has to ask for it.
  const resumed = await startBin('teamlead.js', [
    'resume', record.id, '--state-dir', stateDir, '--wait', '120', '--json',
  ]).done
  assert.equal(resumed.code, 0, resumed.stderr)
  assert.match(resumed.stderr, /TEAMLEAD_TEST_TOKEN/u)
  assert.match(resumed.stderr, /重新提供/u)

  // Once the run is finished there is nothing to start, so the prompt about a
  // variable it will never use is noise.
  const again = await startBin('teamlead.js', [
    'resume', record.id, '--state-dir', stateDir, '--wait', '0', '--json',
  ]).done
  assert.equal(again.code, 0, again.stderr)
  assert.doesNotMatch(again.stderr, /TEAMLEAD_TEST_TOKEN/u)
})

test('a recorded working directory that vanished is reported before any child starts', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const first = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '300',
    '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  const record = await waitForRunRecord(stateDir)
  await killTree(first.child)
  await first.done.catch(() => {})
  await removeTree(workspace)

  const resumed = await startBin('teamlead.js', [
    'resume', record.id, '--state-dir', stateDir, '--wait', '0',
  ]).done
  assert.equal(resumed.code, 1, resumed.stderr)
  assert.match(resumed.stderr, /工作目录/u)
  assert.match(resumed.stderr, /--cwd/u)
  assert.doesNotMatch(resumed.stderr, /^\s+at /mu)
})

test('an unknown run id gets one actionable line per command, never a stack', async t => {
  const { stateDir } = await tempDirs(t)
  for (const command of ['status', 'cancel', 'resume', 'report']) {
    const result = await startBin('teamlead.js', [command, 'nope', '--state-dir', stateDir]).done
    assert.equal(result.code, 1, `${command}: ${result.stderr}`)
    assert.match(result.stderr, /没有找到运行 nope/u, command)
    assert.match(result.stderr, /teamlead list/u, command)
    assert.doesNotMatch(result.stderr, /^\s+at /mu, `${command} must not print a stack`)
    // The shared error mapping points MCP callers at a tool this binary does
    // not have; the CLI must not copy that name.
    assert.doesNotMatch(result.stderr, /superagent_list/u, command)
    if (command === 'resume') {
      assert.doesNotMatch(result.stderr, /预检/u, 'the id must be checked before the worker preflight')
    }
  }
})

test('resuming a run another process still owns names CLI verbs, never a stack', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const alive = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '300',
    '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  const record = await waitForRunRecord(stateDir)

  const result = await startBin('teamlead.js', [
    'resume', record.id, '--state-dir', stateDir, '--wait', '0',
  ]).done
  assert.equal(result.code, 1, result.stderr)
  // One sentence with the three CLI verbs that exist here, not the orchestrator
  // message (which names `superagent_cancel`) and not a 7-line stack.
  assert.match(result.stderr, /还在别的进程里跑/u)
  assert.match(result.stderr, new RegExp(`teamlead status ${record.id}`, 'u'))
  assert.match(result.stderr, new RegExp(`teamlead cancel ${record.id}`, 'u'))
  assert.doesNotMatch(result.stderr, /superagent_/u)
  assert.doesNotMatch(result.stderr, /^\s+at /mu)
  await alive.done.catch(() => {})
})

test('standalone MCP talks about its own tools when a run id is unknown', async t => {
  const { stateDir } = await tempDirs(t)
  const call = (id, name, args) => JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const input = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    call(2, 'teamlead_status', { runId: 'nope' }),
    call(3, 'teamlead_resume', { runId: 'nope', preflight: false }),
  ].join('\n') + '\n'

  const { done } = startBin('teamlead-mcp.js', ['--state-dir', stateDir], { input })
  const { code, stdout, stderr } = await done
  assert.equal(code, 0, stderr)
  const messages = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line))

  for (const id of [2, 3]) {
    const message = messages.find(item => item.id === id)
    assert.ok(message?.result, `no answer for ${id}: ${stdout}\nstderr: ${stderr}`)
    assert.equal(message.result.isError, true)
    const text = message.result.content[0].text
    assert.match(text, /没有找到运行 nope/u)
    assert.match(text, /teamlead_list/u)
    // `superagent_list` exists only in the DSH plugin; an editor model that
    // follows this hint would call a tool this server never exposes.
    assert.doesNotMatch(text, /superagent_/u)
  }
})

test('report tells a missing run apart from a run that has no report yet', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const hanging = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '300',
    '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  await new Promise(resolve => setTimeout(resolve, 1500))
  const listed = JSON.parse((await startBin('teamlead.js', ['list', '--state-dir', stateDir, '--json']).done).stdout)
  const id = listed[0]?.id
  assert.ok(id, 'the hanging run must be listed')

  const pending = await startBin('teamlead.js', ['report', id, '--state-dir', stateDir]).done
  assert.equal(pending.code, 1, pending.stderr)
  assert.match(pending.stdout, /还没有报告/u)
  assert.doesNotMatch(pending.stderr, /没有找到运行/u)

  await killTree(hanging.child)
  await hanging.done.catch(() => {})
})

test('a damaged state file is reported by status and report, not as a missing run', async t => {
  const { stateDir } = await tempDirs(t)
  const runs = path.join(stateDir, 'runs')
  await mkdir(runs, { recursive: true })
  const id = '20261217T020202-abcd'
  await writeFile(path.join(runs, `${id}.json`), '{not json', 'utf8')

  for (const command of ['status', 'report']) {
    // Each read quarantines the file, so put a fresh one back for the next verb.
    if (command === 'report') await writeFile(path.join(runs, `${id}.json`), '{not json', 'utf8')
    const result = await startBin('teamlead.js', [command, id, '--state-dir', stateDir]).done
    assert.equal(result.code, 1, `${command}: ${result.stderr}`)
    assert.match(result.stderr, /不是合法 JSON/u, command)
    assert.doesNotMatch(result.stderr, /没有找到运行/u, command)
    assert.doesNotMatch(result.stderr, /^\s+at /mu, command)
  }
  const names = await readdir(runs)
  assert.ok(names.some(name => name.includes('.corrupt-')), names.join(','))
})

test('unknown-run detection trusts the code and does not match wider prose', async () => {
  const { isUnknownRun } = await import('../bin/teamlead.js')
  assert.equal(isUnknownRun({ code: 'unknown-run' }), true)
  assert.equal(isUnknownRun({ runId: 'r1' }), true)
  assert.equal(isUnknownRun(new Error('unknown run r1; call superagent_list')), true)
  assert.equal(isUnknownRun({ code: 'corrupt-state', runId: 'r1' }), false)
  assert.equal(isUnknownRun(new Error('unknown runner crashed')), false)
  assert.equal(isUnknownRun(new Error('spawn claude ENOENT')), false)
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

test('the budget flags reject bad values with exit 2, and 0 is a limit of calls, not of minutes', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')
  assert.equal(parseArgs(['run', '目标']).maxModelCalls, null)
  assert.equal(parseArgs(['run', '目标']).maxTokens, null)
  assert.equal(parseArgs(['run', '目标']).deadlineMinutes, null)
  assert.equal(parseArgs(['run', '目标', '--max-calls', '0']).maxModelCalls, 0)
  assert.equal(parseArgs(['run', '目标', '--max-tokens', '0']).maxTokens, 0)
  assert.equal(parseArgs(['run', '目标', '--deadline', '720']).deadlineMinutes, 720)
  // `0` on the wall clock is rejected rather than clamped up to one minute.
  assert.throws(() => parseArgs(['run', '目标', '--deadline', '0']), /--deadline/u)

  for (const [flag, message] of [
    ['--max-calls', /--max-calls 需要非负整数/u],
    ['--max-tokens', /--max-tokens 需要非负整数/u],
    ['--deadline', /--deadline 需要 1 到 720/u],
  ]) {
    for (const value of ['-1', '1.5', 'abc', '']) {
      const { code, stderr } = await startBin('teamlead.js', ['run', '目标', flag, value]).done
      assert.equal(code, 2, `${flag} ${JSON.stringify(value)} must exit 2\n${stderr}`)
      assert.match(stderr, message)
    }
  }
  for (const value of ['0', '721', '-1', '1.5']) {
    const { code, stderr } = await startBin('teamlead.js', ['run', '目标', '--deadline', value]).done
    assert.equal(code, 2, `--deadline ${value} must exit 2\n${stderr}`)
    assert.match(stderr, /--deadline 需要 1 到 720/u)
  }
  const missing = await startBin('teamlead.js', ['run', '目标', '--max-calls']).done
  assert.equal(missing.code, 2, missing.stderr)
  assert.match(missing.stderr, /--max-calls 需要一个值/u)
})

test('the usage text states what each budget actually counts', async () => {
  const { code, stdout, stderr } = await startBin('teamlead.js', ['--help']).done
  assert.equal(code, 0, stderr)
  // Semantics a user cannot infer from the flag name alone: call count includes
  // planning and repairs, tokens depend on reported usage, the deadline is one
  // execution window, and a resume cannot raise either ceiling.
  assert.match(stdout, /包含规划尝试和修复重试/u)
  assert.match(stdout, /--max-calls 2 很可能是\s*\n?\s*「规划 \+ 1 个子任务」/u)
  assert.match(stdout, /自定义命令通常不上报，token 闸不会生效/u)
  assert.match(stdout, /deadline 是单次执行窗口，不是整个 run 的总时长/u)
  assert.match(stdout, /在 resume 时只能收紧不能放宽/u)
})

test('--max-calls 2 stops a multi-subtask run early instead of finishing it', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const { code, stdout, stderr } = await startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--no-preflight',
    '--max-calls', '2',
  ], { env: { ...process.env, FAKE_PLAN_MODE: 'multi' } }).done
  // A budget stop is a notice, not a success: the run ends below `completed`.
  assert.equal(code, 1, stderr)
  assert.match(stdout, /原因：model-call budget reached \(2\/2 calls\)/u)
  // The merged text report lists the subtask the cap starved; the budget line
  // itself is printed by the CLI because `lib/report.js` is out of scope here.
  assert.match(stdout, /未交付/u)

  const id = /已开始 (\S+)/u.exec(stderr)?.[1]
  assert.ok(id, `no run id in:\n${stderr}`)
  const listed = await startBin('teamlead.js', ['status', id, '--json', '--state-dir', stateDir]).done
  // `status` on a terminal run reports through the same exit code as `run`.
  assert.equal(listed.code, 1, listed.stderr)
  const run = JSON.parse(listed.stdout)
  assert.match(run.budgetStop.detail, /model-call budget reached/u)
  // Two spawns are the planner plus one worker, not two workers.
  assert.equal(run.counters.spawns, 2)
  assert.notEqual(run.status, 'completed')
  assert.equal(run.limits.maxModelCalls, 2)
})

test('a terminal run prints one failure-attribution line and keeps its exit code', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const shared = ['--agent-command', agentCommand, '--state-dir', stateDir, '--cwd', workspace, '--no-preflight']

  const stopped = await startBin('teamlead.js', [
    'run', '写一份说明', ...shared, '--wait', '120', '--max-calls', '2',
  ], { env: { ...process.env, FAKE_PLAN_MODE: 'multi' } }).done
  assert.equal(stopped.code, 1, stopped.stderr)
  assert.match(stopped.stdout, /失败归因：budget/u)
  // The attribution is derived, not stored as prose: the run file keeps the
  // inputs `classifyRunFailure` reads.
  const id = /已开始 (\S+)/u.exec(stopped.stderr)?.[1]
  assert.ok(id, `no run id in:\n${stopped.stderr}`)
  const listed = JSON.parse((await startBin('teamlead.js', ['status', id, '--json', '--state-dir', stateDir]).done).stdout)
  assert.equal(listed.settlement.status, 'partial')
  assert.equal(listed.settlement.abortCause, 'budget')
  assert.equal(listed.settlement.downgrade, 'budget')

  const finished = await startBin('teamlead.js', [
    'run', '写一份说明', ...shared, '--wait', '120',
  ]).done
  assert.equal(finished.code, 0, finished.stderr)
  assert.doesNotMatch(finished.stdout, /失败归因/u)
})

test('status hands off a terminal run with the next step and the report file', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const shared = ['--agent-command', agentCommand, '--state-dir', stateDir, '--cwd', workspace, '--no-preflight']
  const stopped = await startBin('teamlead.js', [
    'run', '写一份说明', ...shared, '--wait', '120', '--max-calls', '2',
  ], { env: { ...process.env, FAKE_PLAN_MODE: 'multi' } }).done
  assert.equal(stopped.code, 1, stopped.stderr)
  // `run` ends with the report it just produced; the handoff belongs to `status`
  // only, so a script parsing `run` sees the output it always saw.
  assert.doesNotMatch(stopped.stdout, /^下一步：/mu)
  assert.doesNotMatch(stopped.stdout, /^报告：/mu)
  const id = /已开始 (\S+)/u.exec(stopped.stderr)?.[1]
  assert.ok(id, `no run id in:\n${stopped.stderr}`)

  const shown = await startBin('teamlead.js', ['status', id, '--state-dir', stateDir, '--wait', '0']).done
  assert.equal(shown.code, 1, shown.stderr)
  assert.match(shown.stdout, /^下一步：提高预算只能新开 run$/mu)
  const reportLine = /^报告：(.*)$/mu.exec(shown.stdout)?.[1]
  assert.ok(reportLine, `no report line in:\n${shown.stdout}`)
  // The path is the one the engine wrote, not one the CLI guessed.
  assert.equal(reportLine, path.join(stateDir, 'reports', `${id}.md`))
  assert.ok(existsSync(reportLine), `${reportLine} was named but was not written`)
  // Two lines, not a second copy of the report's own `## 未交付` section.
  assert.equal((shown.stdout.match(/^下一步：/gmu) ?? []).length, 1)
  assert.equal((shown.stdout.match(/^报告：/gmu) ?? []).length, 1)

  // `resume` keeps its old output too, even when it stops below `completed`.
  const resumed = await startBin('teamlead.js', [
    'resume', id, ...shared, '--wait', '120',
  ]).done
  assert.equal(resumed.code, 1, resumed.stderr)
  assert.doesNotMatch(resumed.stdout, /^下一步：/mu)
  assert.doesNotMatch(resumed.stdout, /^报告：/mu)
})

test('status gives an interrupted run no failure attribution when nothing failed', async t => {
  const { stateDir } = await tempDirs(t)
  const runs = path.join(stateDir, 'runs')
  await mkdir(runs, { recursive: true })
  // The record a host process leaves when it disappears: `interrupted`, an
  // error explaining the disappearance, and no failing subtask behind it.
  const id = 'run-interrupted-quiet'
  const file = path.join(runs, `${id}.json`)
  await writeFile(file, `${JSON.stringify({
    id,
    status: 'interrupted',
    goal: '写一份说明',
    error: 'host process stopped while the run was active',
    createdAt: '2026-12-19T00:00:00.000Z',
    finishedAt: '2026-12-19T00:10:00.000Z',
    subtasks: [{ key: 'w1', index: 1, title: '写说明', status: 'pending' }],
    reclaimed: { at: '2026-12-19T00:10:00.000Z', basis: 'heartbeat stale' },
    counters: { spawns: 0 },
  }, null, 2)}\n`, 'utf8')
  const before = await readFile(file, 'utf8')

  const shown = await startBin('teamlead.js', ['status', id, '--state-dir', stateDir, '--wait', '0']).done
  // Interrupted is still a non-zero exit and still explains itself; only the
  // attribution line is gone, because nothing was blamed.
  assert.equal(shown.code, 1, shown.stderr)
  assert.match(shown.stdout, /原因：host process stopped while the run was active/u)
  assert.doesNotMatch(shown.stdout, /失败归因/u)
  // Nothing is blamed, so no next step is invented; the report has no artifact
  // either, so the handoff names the command instead of a path.
  assert.doesNotMatch(shown.stdout, /下一步：/u)
  assert.match(shown.stdout, /报告：teamlead report run-interrupted-quiet/u)
  assert.equal(await readFile(file, 'utf8'), before, 'status must not rewrite the run file')

  const listed = await startBin('teamlead.js', ['status', id, '--state-dir', stateDir, '--wait', '0', '--json']).done
  const run = JSON.parse(listed.stdout)
  assert.equal(run.status, 'interrupted')
  assert.equal(run.settlement, undefined)
  assert.equal(run.failureKind, undefined)
})

test('status --wait 0 reports a terminal run instead of calling it running', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const shared = ['--agent-command', agentCommand, '--state-dir', stateDir, '--cwd', workspace, '--no-preflight']
  const status = (id, ...extra) => startBin('teamlead.js', ['status', id, '--state-dir', stateDir, ...extra]).done

  const partial = JSON.parse((await startBin('teamlead.js', [
    'run', '写一份说明', ...shared, '--wait', '120', '--max-calls', '2', '--json',
  ], { env: { ...process.env, FAKE_PLAN_MODE: 'multi' } }).done).stdout)
  assert.equal(partial.status, 'partial', partial.error ?? '')
  const stopped = await status(partial.id, '--wait', '0')
  // A finished run has nothing left to wait for: the code and the report are
  // the same ones `--json` and `report` already give.
  assert.equal(stopped.code, 1, stopped.stderr)
  assert.match(stopped.stdout, /未交付/u)
  assert.doesNotMatch(stopped.stdout, /还在跑/u)
  assert.equal((await status(partial.id, '--json')).code, 1)

  const finished = JSON.parse((await startBin('teamlead.js', [
    'run', '写一份说明', ...shared, '--wait', '120', '--json',
  ]).done).stdout)
  assert.equal(finished.status, 'completed', finished.error ?? '')
  const done = await status(finished.id, '--wait', '0')
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stdout, /子任务已经执行/u)
  assert.doesNotMatch(done.stdout, /还在跑/u)
  // A clean completion has nothing to hand off.
  assert.doesNotMatch(done.stdout, /^下一步：/mu)

  // A run that is still alive keeps the old answer: waiting is the next step.
  const alive = startBin('teamlead.js', [
    'run', '写一份说明', ...shared, '--wait', '300', '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  await new Promise(resolve => setTimeout(resolve, 1500))
  const listed = JSON.parse((await startBin('teamlead.js', ['list', '--state-dir', stateDir, '--json']).done).stdout)
  const running = listed.find(run => run.id !== partial.id && run.id !== finished.id)
  const waiting = await status(running.id, '--wait', '0')
  assert.equal(waiting.code, 0, waiting.stderr)
  assert.match(waiting.stdout, /还在跑/u)
  await killTree(alive.child)
  await alive.done.catch(() => {})
})

test('status without --wait reads one snapshot, and --wait is what waits', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const shared = ['--agent-command', agentCommand, '--state-dir', stateDir, '--cwd', workspace, '--no-preflight']
  const alive = startBin('teamlead.js', [
    'run', '写一份说明', ...shared, '--wait', '300', '--json',
  ], { env: { ...process.env, FAKE_AGENT_HANG_MS: '3000' } })
  const record = await waitForRunRecord(stateDir)

  // The plain form used to inherit the 3600-second wait and block for the whole
  // run (6006 ms measured); it is a file read now.
  const plainStart = Date.now()
  const plain = await startBin('teamlead.js', ['status', record.id, '--state-dir', stateDir]).done
  const plainMs = Date.now() - plainStart
  assert.equal(plain.code, 0, plain.stderr)
  assert.match(plain.stdout, /还在跑/u)
  assert.ok(plainMs < 2500, `plain status took ${plainMs}ms instead of returning at once`)

  // `--wait` is the opt-in, and it still returns the finished report.
  const waitStart = Date.now()
  const waited = await startBin('teamlead.js', [
    'status', record.id, '--state-dir', stateDir, '--wait', '60',
  ]).done
  assert.equal(waited.code, 0, waited.stderr)
  assert.match(waited.stdout, /子任务已经执行/u)
  assert.ok(Date.now() - waitStart > 2500, '--wait must wait for the run to end')
  await alive.done.catch(() => {})
})

test('the wait default belongs to the command, and --wait 0 still means no wait', async () => {
  const { parseArgs } = await import('../bin/teamlead.js')
  assert.equal(parseArgs(['status', 'r1']).waitSeconds, 0)
  assert.equal(parseArgs(['status', 'r1', '--wait', '5']).waitSeconds, 5)
  assert.equal(parseArgs(['status', 'r1', '--wait', '0']).waitSeconds, 0)
  // `run` and `resume` still wait for the merged report by default.
  assert.equal(parseArgs(['run', '目标']).waitSeconds, 3600)
  assert.equal(parseArgs(['resume', 'r1']).waitSeconds, 3600)
})

test('status prints the conflict files, both branches and the resolving command, once per error', async t => {
  const { stateDir } = await tempDirs(t)
  const runs = path.join(stateDir, 'runs')
  await mkdir(runs, { recursive: true })
  const id = '20261218T030303-abcd'
  const reason = 'worker exited during the merge step'
  await writeFile(path.join(runs, `${id}.json`), JSON.stringify({
    id,
    status: 'completed',
    goal: '合并两份改动',
    createdAt: '2026-12-18T03:03:03.000Z',
    finishedAt: '2026-12-18T03:04:03.000Z',
    subtasks: [{ index: 1, title: '写说明', status: 'completed', result: 'ok' }],
    error: reason,
    workspace: {
      mode: 'git-worktree',
      base: '/repo',
      root: '/repo/.superagent/worktrees',
      merges: [{
        index: 2,
        status: 'conflict',
        files: ['notes.txt', 'src/app.js'],
        branch: `superagent/${id}-w2`,
        dir: `/repo/.superagent/worktrees/${id}/w2`,
      }],
    },
  }), 'utf8')

  const result = await startBin('teamlead.js', ['status', id, '--state-dir', stateDir]).done
  assert.equal(result.code, 0, result.stderr)
  // The same section and wording `superagent_status` gives, not a generic hint.
  assert.match(result.stdout, /workspace conflict/u)
  assert.match(result.stdout, /notes\.txt, src\/app\.js/u)
  assert.match(result.stdout, new RegExp(`branch superagent/${id}-w2`, 'u'))
  assert.match(result.stdout, new RegExp(`git -C "/repo" merge superagent/${id}-w2`, 'u'))
  assert.equal(result.stdout.split(reason).length - 1, 1, `the error must be printed once:\n${result.stdout}`)
})

test('status says a completed run still holds an answer resume has to apply', async t => {
  const { stateDir } = await tempDirs(t)
  const runs = path.join(stateDir, 'runs')
  await mkdir(runs, { recursive: true })
  const write = async (name, extra) => {
    const id = `20261218T040404-${name}`
    await writeFile(path.join(runs, `${id}.json`), JSON.stringify({
      id,
      status: 'completed',
      goal: '按答复重新汇总',
      createdAt: '2026-12-18T04:04:04.000Z',
      finishedAt: '2026-12-18T04:05:04.000Z',
      subtasks: [{ index: 1, title: '写说明', status: 'completed', result: 'ok' }],
      ...extra,
    }), 'utf8')
    return id
  }
  const status = id => startBin('teamlead.js', ['status', id, '--state-dir', stateDir]).done

  // 没有未应用答复时，输出保持原样：一行摘要，没有多余提示。
  const clean = await write('clean', {})
  const cleanOut = await status(clean)
  assert.equal(cleanOut.code, 0, cleanOut.stderr)
  assert.equal(cleanOut.stdout, `${clean}  completed  1/1 子任务完成\n`)
  const applied = await write('applied', {
    followups: [{ kind: 'answer', attentionId: 'q1', appliedAt: '2026-12-18T04:06:04.000Z' }],
  })
  assert.equal((await status(applied)).stdout, `${applied}  completed  1/1 子任务完成\n`)

  // answer 已落盘、重启失败，appliedAt 仍是空的：done 的记录要自己说出来。
  const pending = await write('pending', {
    followups: [{ kind: 'answer', attentionId: 'q1', text: '选 B', appliedAt: null }],
  })
  const pendingOut = await status(pending)
  assert.equal(pendingOut.code, 0, pendingOut.stderr)
  assert.match(pendingOut.stdout, /有一个答复还没用上，下次 resume 会重新汇总（可能产生调用）。/u)
  assert.match(pendingOut.stdout, /1\/1 子任务完成/u)
})

test('high budget flags are wired into the run limits', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const { done } = startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--no-preflight',
    '--max-calls', '50',
    '--max-tokens', '1000000',
    '--deadline', '5',
    '--json',
  ])
  const { code, stdout, stderr } = await done
  assert.equal(code, 0, stderr)
  const run = JSON.parse(stdout)
  assert.equal(run.status, 'completed', run.error ?? '')
  assert.equal(run.limits.maxModelCalls, 50)
  assert.equal(run.limits.maxTokens, 1000000)
  assert.equal(run.limits.deadlineMinutes, 5)
})

test('resume cannot widen a call budget the run was stopped under', async t => {
  const { stateDir, workspace } = await tempDirs(t)
  const first = await startBin('teamlead.js', [
    'run', '写一份说明',
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--no-preflight',
    '--max-calls', '2',
    '--json',
  ], { env: { ...process.env, FAKE_PLAN_MODE: 'multi' } }).done
  assert.equal(first.code, 1, first.stderr)
  const stopped = JSON.parse(first.stdout)
  assert.notEqual(stopped.status, 'completed')

  // Raising the flag on resume is the thing the usage text warns about: the run
  // keeps the ceiling it started under, so the budget stop holds.
  const resumed = await startBin('teamlead.js', [
    'resume', stopped.id,
    '--agent-command', agentCommand,
    '--state-dir', stateDir,
    '--cwd', workspace,
    '--wait', '120',
    '--no-preflight',
    '--max-calls', '100',
    '--json',
  ]).done
  assert.equal(resumed.code, 1, resumed.stderr)
  const run = JSON.parse(resumed.stdout)
  assert.equal(run.limits.maxModelCalls, 2)
  assert.equal(run.overrides.maxModelCalls, 2)
  assert.notEqual(run.status, 'completed')
})

test('an unknown flag stops the MCP entry point with a usage message on stderr', async () => {
  const { done } = startBin('teamlead-mcp.js', ['--nope', 'x'], { input: '' })
  const { code, stdout, stderr } = await done
  assert.equal(code, 2)
  assert.equal(stdout, '', 'stdout belongs to JSON-RPC and must stay empty')
  assert.match(stderr, /未知参数/u)
})

/**
 * Start a bin the way npm's POSIX .bin entry starts it: `process.argv[1]` is
 * the symlink, while `import.meta.url` is already the real file.
 */
function startLinkedBin(link, args, { timeoutMs = 90_000 } = {}) {
  const child = spawn(process.execPath, [link, ...args], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${path.basename(link)} did not finish in ${timeoutMs}ms\nstderr: ${stderr}`))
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
  return done
}

test('both entry points run when npm has linked them as a symlink', async t => {
  // npm creates symlinks on POSIX and .cmd shims on Windows, so only the
  // symlink case can regress. It did: comparing `argv[1]` with
  // `import.meta.url` without following the link made `npx` print nothing and
  // exit 0, and an MCP client got an empty session.
  if (process.platform === 'win32') return t.skip('npm installs .cmd shims on Windows')

  const dir = await mkdtemp(path.join(os.tmpdir(), 'teamlead-bin-link-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { readFile } = await import('node:fs/promises')
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))

  const cli = path.join(dir, 'teamlead')
  await symlink(path.join(root, 'bin', 'teamlead.js'), cli)
  const version = await startLinkedBin(cli, ['--version'])
  assert.equal(version.code, 0, version.stderr)
  assert.equal(version.stdout.trim(), pkg.version)

  const mcp = path.join(dir, 'teamlead-mcp')
  await symlink(path.join(root, 'bin', 'teamlead-mcp.js'), mcp)
  const unusable = await startLinkedBin(mcp, ['--nope', 'x'])
  assert.equal(unusable.code, 2)
  assert.match(unusable.stderr, /未知参数/u)
})
