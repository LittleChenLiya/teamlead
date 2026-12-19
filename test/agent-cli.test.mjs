import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  AGENT_PRESETS,
  bundledCandidates,
  createAgentCli,
  customAgentPreset,
  parseAgentOutput,
  parseClaudeJson,
  parseEnvAssignments,
  parseOpencodeJson,
  parsePlainText,
  presetBackend,
  resolveAgentPreset,
  usageOf,
} from '../lib/agent-cli.js'

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-agent-cli.mjs')
const echoFixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'echo-agent-cli.mjs')
const promptFileFixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'prompt-file-agent-cli.mjs')

/** The fake CLI, wired the way the claude preset is wired. */
function fakeCli(extra = {}) {
  return createAgentCli({
    preset: {
      name: 'fake',
      command: process.execPath,
      args: [fixture],
      stdin: true,
      shellOnWindows: false,
      parse: parseClaudeJson,
    },
    ...extra,
  })
}

test('a child runs from a CLI and reports its text', async () => {
  const agent = fakeCli()
  const handle = await agent.spawnChild({ label: 'w1', prompt: '随便一个任务' })
  const result = await handle.result
  assert.equal(result.stopReason, 'completed')
  assert.equal(result.output[0].text, '合并结果：子任务已经执行。')
})

test('usage is read back for the child that produced it', async () => {
  const agent = fakeCli()
  const handle = await agent.spawnChild({ label: 'w1', prompt: '随便一个任务' })
  await handle.result
  const usage = await agent.readUsage(handle.childId)
  assert.equal(usage.inputTokens, 10)
  assert.equal(usage.outputTokens, 5)
  assert.equal(usage.cacheReadTokens, 2)
  assert.equal(usage.totalTokens, 17)
  assert.equal(usage.modelCalls, 1)
})

test('a backward usage block is ignored instead of inventing tokens', async () => {
  assert.equal(usageOf({ usage: {} }), null)
  assert.equal(usageOf({}), null)
})

test('a CLI that exits non-zero fails the child instead of returning text', async () => {
  const agent = createAgentCli({
    preset: {
      name: 'broken',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("partial"); process.exit(3)'],
      stdin: false,
      shellOnWindows: false,
      parse: parseClaudeJson,
    },
  })
  const result = await (await agent.spawnChild({ label: 'w1', prompt: 'x' })).result
  assert.equal(result.stopReason, 'failed')
  assert.match(result.diagnostic, /partial/)
})

test('a running child exposes bounded output diagnostics for planner stalls', async () => {
  const agent = createAgentCli({
    preset: {
      name: 'slow-output',
      command: process.execPath,
      args: ['-e', 'process.stderr.write("upstream 502 still retrying");setTimeout(()=>process.exit(1),5000)'],
      stdin: false,
      shellOnWindows: false,
      parse: parseAgentOutput,
    },
  })
  const handle = await agent.spawnChild({ label: 'planner', prompt: 'x' })
  await new Promise(resolve => setTimeout(resolve, 150))
  const snapshot = handle.diagnostic()
  assert.ok(snapshot.stderrBytes > 0)
  assert.match(snapshot.stderrTail, /502/u)
  assert.ok(snapshot.idleMs >= 0)
  await handle.dispose()
  await handle.result
})

test('an aborted child stops with the cancelled reason', async () => {
  const agent = fakeCli({ env: { ...process.env, FAKE_AGENT_HANG: '1' }, timeoutMs: 60_000 })
  const controller = new AbortController()
  const handle = await agent.spawnChild({ label: 'w1', prompt: 'x', signal: controller.signal })
  setTimeout(() => controller.abort(), 100)
  const result = await handle.result
  assert.equal(result.stopReason, 'cancelled')
})

test('cancelling a shell-wrapped agent stops the agent, not just the shell', {
  skip: process.platform === 'win32' ? 'the POSIX process group is what this exercises' : false,
}, async () => {
  // `--agent-command` always runs through `sh -c`, so the tree is
  // teamlead → sh → agent. Killing only the shell left the agent adopted by
  // init, still writing into the worktree; the heartbeat is that write.
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'teamlead-heartbeat-'))
  const heartbeat = path.join(dir, 'heartbeat.log')
  const agent = createAgentCli({
    commandLine: `"${process.execPath}" "${fixture}"`,
    env: {
      ...process.env,
      // Long enough that a survivor is obvious, short enough not to hold the
      // suite open when the cancel fails.
      FAKE_AGENT_HANG_MS: '8000',
      FAKE_AGENT_HEARTBEAT_FILE: heartbeat,
    },
    timeoutMs: 60_000,
  })
  const controller = new AbortController()
  try {
    const handle = await agent.spawnChild({ label: 'w1', prompt: 'x', signal: controller.signal })
    const beat = () => fsp.readFile(heartbeat, 'utf8').then(text => text.length, () => 0)
    const started = Date.now()
    while (await beat() === 0 && Date.now() - started < 5000) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(await beat() > 0, 'the fake agent never started writing its heartbeat')

    controller.abort()
    // Let the signal land before the baseline, so a beat already in flight is
    // not counted as survival.
    await new Promise(resolve => setTimeout(resolve, 200))
    const sizeAtCancel = await beat()
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(await beat(), sizeAtCancel, 'the agent kept writing after the cancel')

    const result = await handle.result
    assert.equal(result.stopReason, 'cancelled')
  } finally {
    controller.abort()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('a command line the user already runs can be the backend', async () => {
  const agent = createAgentCli({ commandLine: `"${process.execPath}" "${fixture}"` })
  assert.equal(agent.preset.name, 'custom')
  const result = await (await agent.spawnChild({ label: 'w1', prompt: 'x' })).result
  assert.equal(result.stopReason, 'completed')
  assert.equal(result.output[0].text, '合并结果：子任务已经执行。')
})

test('TEAMLEAD_AGENT_COMMAND selects a custom backend, but a named one still wins', () => {
  const custom = resolveAgentPreset(null, { TEAMLEAD_AGENT_COMMAND: 'my-agent --flag' })
  assert.equal(custom.name, 'custom')
  assert.equal(custom.command, 'my-agent --flag')
  assert.equal(resolveAgentPreset('codex', { TEAMLEAD_AGENT_COMMAND: 'my-agent' }).name, 'codex')
  assert.throws(() => customAgentPreset('   '), /non-empty/u)
})

test('a custom command gets the prompt on stdin and no added argument', async () => {
  const agent = createAgentCli({ commandLine: `"${process.execPath}" "${echoFixture}"` })
  const result = await (await agent.spawnChild({ label: 'w1', prompt: '原始提示' })).result
  assert.equal(result.stopReason, 'completed')
  const seen = JSON.parse(result.output[0].text)
  assert.deepEqual(seen.args, [], 'the custom command must not receive a trailing "-"')
  assert.equal(seen.prompt, '原始提示')
})

test('{prompt_file} hands the prompt to a command that only takes a path, then removes it', async () => {
  const agent = createAgentCli({
    commandLine: `"${process.execPath}" "${promptFileFixture}" {prompt_file}`,
  })
  const result = await (await agent.spawnChild({ label: 'w1', prompt: '写一份摘要' })).result
  assert.equal(result.stopReason, 'completed')
  const seen = JSON.parse(result.output[0].text)
  assert.equal(seen.text, '写一份摘要')
  // The path is ours, so nothing the user typed reaches the shell string.
  assert.match(seen.file, /teamlead-prompt-[0-9a-f-]+\.txt$/u)
  assert.equal(existsSync(seen.file), false, 'the prompt file must not be left behind')
})

test('an unknown CLI output is read as text, a claude envelope keeps its usage', () => {
  assert.deepEqual(parseAgentOutput('只是一行答案\n'), { text: '只是一行答案', usage: null, isError: false })
  const claude = parseAgentOutput(JSON.stringify({ type: 'result', result: '答案', usage: { input_tokens: 3 } }))
  assert.equal(claude.text, '答案')
  assert.equal(claude.usage.inputTokens, 3)
  // Another tool's JSON keeps its shape instead of collapsing to an empty answer.
  assert.equal(parseAgentOutput('{"other":"shape"}').text, '{"other":"shape"}')
})

test('--agent-env assignments are parsed, and a bad one is refused', () => {
  assert.deepEqual(parseEnvAssignments([]), {})
  assert.deepEqual(parseEnvAssignments(['A=1', ' B=two words ']), { A: '1', B: 'two words' })
  assert.throws(() => parseEnvAssignments(['NOEQUALS']), /KEY=VALUE/u)
  assert.throws(() => parseEnvAssignments(['1A=x']), /not a valid/u)
  // A stale token silently shadowing a fresh one is hard to spot from output.
  assert.throws(() => parseEnvAssignments(['A=1', 'A=2']), /more than once/u)
})

test('an env patch reaches the child and stays out of this process', async () => {
  const agent = createAgentCli({
    preset: {
      name: 'echo',
      command: process.execPath,
      args: [echoFixture],
      stdin: true,
      shellOnWindows: false,
      parse: parseAgentOutput,
    },
    env: { TEAMLEAD_TEST_ENV: 'relay-ok' },
  })
  const result = await (await agent.spawnChild({ label: 'w1', prompt: '随便一个任务' })).result
  const seen = JSON.parse(result.output[0].text)
  assert.equal(seen.env, 'relay-ok')
  assert.equal(process.env.TEAMLEAD_TEST_ENV, undefined)
})

test('a host preset the CLI cannot express degrades instead of failing the child', async () => {
  const logs = []
  const agent = fakeCli({ log: message => logs.push(message) })
  // `planner` is the plugin's default planner preset: a host narrows the tools
  // of that child, and a CLI has no per-call equivalent. Failing here would
  // fail the whole run over a configuration detail.
  const first = await (await agent.spawnChild({ label: 'planner', prompt: 'x', preset: 'planner' })).result
  assert.equal(first.stopReason, 'completed')
  assert.match(logs.join('\n'), /preset "planner" has no CLI equivalent/)
  assert.match(logs.join('\n'), /only its working directory bounds/)
  // Reported once per backend, not once per child.
  await (await agent.spawnChild({ label: 'planner', prompt: 'x', preset: 'planner' })).result
  assert.equal(logs.filter(line => /has no CLI equivalent/.test(line)).length, 1)
})

test('a preset that names a CLI backend is honoured instead of ignored', async () => {
  const echo = {
    name: 'echo',
    command: process.execPath,
    args: [echoFixture],
    stdin: true,
    shellOnWindows: false,
    parse: parseAgentOutput,
  }
  const agent = fakeCli({ presets: { echo } })
  const result = await (await agent.spawnChild({ label: 'w1', prompt: '走另一个后端', preset: ' echo ' })).result
  assert.equal(result.stopReason, 'completed')
  const seen = JSON.parse(result.output[0].text)
  assert.equal(seen.prompt, '走另一个后端')
  assert.deepEqual(seen.args, ['-'], 'the child ran the requested backend, not the configured one')
  // An unknown name cannot be expressed and is not guessed into a command.
  assert.equal(presetBackend('planner'), null)
  assert.equal(presetBackend(''), null)
  assert.equal(presetBackend('echo', process.env, { echo }).name, 'echo')
})

test('a preset naming a CLI that is not installed falls back instead of failing the child', async () => {
  // `preset: 'codex'` on a machine without codex must not spawn a missing
  // command: the child keeps the backend that works, and the degradation is
  // visible in the log.
  const missing = {
    name: 'codex',
    command: 'teamlead-missing-backend-command',
    args: [],
    stdin: true,
    shellOnWindows: false,
    parse: parsePlainText,
  }
  assert.equal(presetBackend('codex', process.env, { codex: missing }), null)

  const logs = []
  const agent = fakeCli({ presets: { codex: missing }, log: message => logs.push(message) })
  const result = await (await agent.spawnChild({ label: 'w1', prompt: 'x', preset: 'codex' })).result
  assert.equal(result.stopReason, 'completed')
  assert.match(logs.join('\n'), /preset "codex" names a CLI backend whose command is not installed/)
  assert.match(logs.join('\n'), /only its working directory bounds/)
})


test('opencode events become one answer and a summed usage record', () => {
  const stdout = [
    JSON.stringify({ type: 'step_start', part: {} }),
    JSON.stringify({ type: 'text', part: { type: 'text', text: '第一段' } }),
    JSON.stringify({ type: 'tool', part: { type: 'tool', tool: 'write' } }),
    JSON.stringify({ type: 'step_finish', part: { tokens: { input: 100, output: 7, cache: { read: 20 } } } }),
    JSON.stringify({ type: 'text', part: { type: 'text', text: '第二段' } }),
    'not json at all',
    JSON.stringify({ type: 'step_finish', part: { tokens: { input: 10, output: 3, cache: { read: 0 } } } }),
  ].join('\n')
  const parsed = parseOpencodeJson(stdout)
  assert.equal(parsed.text, '第一段\n第二段')
  assert.equal(parsed.isError, false)
  assert.equal(parsed.usage.inputTokens, 110)
  assert.equal(parsed.usage.outputTokens, 10)
  assert.equal(parsed.usage.cacheReadTokens, 20)
  assert.equal(parsed.usage.totalTokens, 140)
  assert.equal(parsed.usage.modelCalls, 2)
})

test('an opencode error event is a failure, never an empty answer', () => {
  const parsed = parseOpencodeJson(JSON.stringify({ type: 'error', error: { message: '模型额度用完了' } }))
  assert.equal(parsed.isError, true)
  assert.equal(parsed.text, '模型额度用完了')
  assert.equal(parsed.usage, null)
})

test('the opencode preset keeps the prompt on stdin and reads the json events', () => {
  const preset = AGENT_PRESETS.opencode
  assert.deepEqual([...preset.args], ['run', '--auto', '--format', 'json'])
  assert.equal(preset.stdin, true)
  // Appending the claude-style `-` would make opencode treat it as a message.
  assert.equal(preset.appendStdinArg, false)
  assert.equal(preset.parse, parseOpencodeJson)
  assert.equal(resolveAgentPreset('opencode').name, 'opencode')
})

test('the bundled CLI is only looked for on Windows and only when missing from PATH', async () => {
  const fake = { LOCALAPPDATA: path.join('C:', 'Users', 'someone', 'AppData', 'Local') }
  const candidates = bundledCandidates('opencode', fake)
  if (process.platform === 'win32') {
    assert.deepEqual(candidates, [path.join(fake.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe')])
  } else {
    assert.deepEqual(candidates, [], 'other platforms install the CLI on PATH instead')
  }
  // A backend without a known desktop bundle never guesses a path.
  assert.deepEqual(bundledCandidates('claude', fake), [])

  // The fallback is a real file check, so a fake install proves it is wired up.
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'teamlead-bundled-'))
  const exe = path.join(root, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe')
  await fsp.mkdir(path.dirname(exe), { recursive: true })
  await fsp.writeFile(exe, '')
  try {
    const resolved = resolveAgentPreset('opencode', { LOCALAPPDATA: root, PATH: '', PATHEXT: '.EXE' })
    assert.equal(resolved.command, process.platform === 'win32' ? exe : 'opencode')
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})
