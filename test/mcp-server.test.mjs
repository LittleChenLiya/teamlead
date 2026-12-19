import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import {
  MCP_PROTOCOL_VERSIONS,
  MCP_TOOL_NAMES,
  createMcpServer,
  createToolHandlers,
  renderRunText,
  serveStdio,
  summarizeRun,
  toolFailureText,
} from '../lib/mcp-server.js'
import { corruptStateError } from '../lib/errors.js'

const noPreflight = async () => ({ ok: true })

/**
 * A runtime with the same five methods the standalone runtime exposes. The
 * protocol tests only care about the shapes it returns, so no orchestrator,
 * store, or child process is involved.
 */
function fakeRuntime({ report = '合并报告正文' } = {}) {
  const calls = []
  const run = {
    id: 'run-1',
    status: 'completed',
    goal: '把反馈归成三类',
    createdAt: '2026-12-03T10:00:00.000Z',
    finishedAt: '2026-12-03T10:01:00.000Z',
    error: null,
    subtasks: [
      { index: 1, title: '读取反馈', status: 'completed' },
      { index: 2, title: '归类', status: 'failed', error: '缺少输入' },
    ],
  }
  return {
    calls,
    async start(goal, extra = {}) {
      calls.push(['start', goal, extra])
      return { id: 'run-1', status: 'queued', goal, subtasks: [] }
    },
    async status(runId, waitSeconds = 0) {
      calls.push(['status', runId, waitSeconds])
      if (runId !== 'run-1') throw new Error(`unknown run ${runId}`)
      return run
    },
    async list() {
      calls.push(['list'])
      return [run]
    },
    async resume(runId) {
      calls.push(['resume', runId])
      if (runId !== 'run-1') throw new Error(`unknown run ${runId}`)
      return { ...run, status: 'running' }
    },
    async cancel(runId) {
      calls.push(['cancel', runId])
      return { ...run, status: 'cancelled' }
    },
    async report(runId) {
      calls.push(['report', runId])
      return runId === 'run-1' ? report : null
    },
  }
}

function rpc(method, params = {}, id = 1) {
  return { jsonrpc: '2.0', id, method, params }
}

test('initialize echoes a supported protocol version and advertises tools', async () => {
  const server = createMcpServer({
    runtime: fakeRuntime(),
    serverInfo: { name: 'teamlead', version: '9.9.9' },
  })
  const response = await server.handle(rpc('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSIONS[1],
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  }))
  assert.equal(response.result.protocolVersion, MCP_PROTOCOL_VERSIONS[1])
  assert.deepEqual(response.result.serverInfo, { name: 'teamlead', version: '9.9.9' })
  assert.ok(response.result.capabilities.tools)
  assert.match(response.result.instructions, /teamlead_run/u)

  const unknown = await server.handle(rpc('initialize', { protocolVersion: '1999-01-01' }))
  assert.equal(unknown.result.protocolVersion, MCP_PROTOCOL_VERSIONS[0])
})

test('tools/list names every runtime tool and every schema says it takes an object', async () => {
  const server = createMcpServer({ preflight: noPreflight, runtime: fakeRuntime() })
  const response = await server.handle(rpc('tools/list'))
  assert.deepEqual(response.result.tools.map(tool => tool.name), [...MCP_TOOL_NAMES])
  for (const tool of response.result.tools) {
    assert.ok(tool.description, `${tool.name} needs a description`)
    assert.equal(tool.inputSchema.type, 'object')
  }
  const runTool = response.result.tools.find(tool => tool.name === 'teamlead_run')
  assert.deepEqual(runTool.inputSchema.required, ['goal'])
})

test('teamlead_run starts a run and returns the report when it is already finished', async () => {
  const runtime = fakeRuntime()
  const server = createMcpServer({ preflight: noPreflight, runtime })
  const response = await server.handle(rpc('tools/call', {
    name: 'teamlead_run',
    arguments: { goal: '把反馈归成三类', maxSubtasks: 3 },
  }))
  assert.equal(response.result.isError, undefined)
  assert.match(response.result.content[0].text, /run run-1  completed/u)
  assert.match(response.result.content[0].text, /合并报告正文/u)
  assert.equal(response.result.structuredContent.run.status, 'completed')
  assert.deepEqual(runtime.calls[0], ['start', '把反馈归成三类', { overrides: { maxSubtasks: 3 } }])
})

test('teamlead_run waits only when waitSeconds is a positive number', async () => {
  const runtime = fakeRuntime()
  const server = createMcpServer({ preflight: noPreflight, runtime })
  await server.handle(rpc('tools/call', {
    name: 'teamlead_run',
    arguments: { goal: '等一会儿', waitSeconds: 30 },
  }))
  assert.deepEqual(runtime.calls.filter(call => call[0] === 'status')[0], ['status', 'run-1', 30])
})

test('teamlead_status passes the wait and renders subtask failures', async () => {
  const runtime = fakeRuntime()
  const server = createMcpServer({ preflight: noPreflight, runtime })
  const response = await server.handle(rpc('tools/call', {
    name: 'teamlead_status',
    arguments: { runId: 'run-1', waitSeconds: 5 },
  }))
  assert.deepEqual(runtime.calls[0], ['status', 'run-1', 5])
  assert.match(response.result.content[0].text, /1\/2 完成/u)
  assert.match(response.result.content[0].text, /缺少输入/u)
})

test('teamlead_resume adopts an interrupted run and can wait for it', async () => {
  const runtime = fakeRuntime()
  const server = createMcpServer({ preflight: noPreflight, runtime })
  const response = await server.handle(rpc('tools/call', {
    name: 'teamlead_resume',
    arguments: { runId: 'run-1', waitSeconds: 60 },
  }))
  assert.deepEqual(runtime.calls[0], ['resume', 'run-1'])
  assert.deepEqual(runtime.calls[1], ['status', 'run-1', 60])
  assert.equal(response.result.structuredContent.run.status, 'completed')
})

test('teamlead_list counts finished subtasks per run', async () => {
  const server = createMcpServer({ preflight: noPreflight, runtime: fakeRuntime() })
  const response = await server.handle(rpc('tools/call', {
    name: 'teamlead_list',
    arguments: { limit: 5 },
  }))
  assert.match(response.result.content[0].text, /run-1  completed  1\/2 子任务完成/u)
  assert.equal(response.result.structuredContent.runs.length, 1)
})

test('teamlead_report returns the merged report or says there is none', async () => {
  const server = createMcpServer({ preflight: noPreflight, runtime: fakeRuntime({ report: null }) })
  const response = await server.handle(rpc('tools/call', {
    name: 'teamlead_report',
    arguments: { runId: 'run-1' },
  }))
  assert.match(response.result.content[0].text, /还没有合并报告/u)
})

test('an unknown tool is a protocol error, not a tool result', async () => {
  const server = createMcpServer({ preflight: noPreflight, runtime: fakeRuntime() })
  const response = await server.handle(rpc('tools/call', { name: 'teamlead_nope', arguments: {} }))
  assert.equal(response.error.code, -32602)
  assert.match(response.error.message, /teamlead_nope/u)
})

test('a runtime failure becomes a tool result with isError, so the caller can read it', async () => {
  const server = createMcpServer({ preflight: noPreflight, runtime: fakeRuntime() })
  const missing = await server.handle(rpc('tools/call', {
    name: 'teamlead_status',
    arguments: { runId: 'run-missing' },
  }))
  assert.equal(missing.result.isError, true)
  // The shared error text points at `superagent_list`, a DSH tool this server
  // does not expose; the caller must be told about a tool it can actually call.
  assert.match(missing.result.content[0].text, /没有找到运行 run-missing/u)
  assert.match(missing.result.content[0].text, /teamlead_list/u)
  assert.doesNotMatch(missing.result.content[0].text, /superagent_/u)

  const noGoal = await server.handle(rpc('tools/call', { name: 'teamlead_run', arguments: {} }))
  assert.equal(noGoal.result.isError, true)
  assert.match(noGoal.result.content[0].text, /goal/u)
})

test('a run owned elsewhere is explained with this server’s own verbs', () => {
  const owned = toolFailureText(
    new Error('run 20260101T000000-abcd is still owned by a live process (pid 42); '
      + 'resuming it here would run the same subtasks twice and double the spend. '
      + 'Cancel it with superagent_cancel first, or wait for it to finish.'),
  )
  assert.match(owned, /还在别的进程里跑/u)
  assert.match(owned, /20260101T000000-abcd/u)
  assert.match(owned, /teamlead_status/u)
  assert.match(owned, /teamlead_cancel/u)
  assert.doesNotMatch(owned, /superagent_/u)

  // Anything else keeps the runtime's own message instead of being rewritten.
  assert.match(toolFailureText(new Error('spawn claude ENOENT')), /spawn claude ENOENT/u)
})

test('a run still active in this process is rewritten, not passed through', () => {
  // Standalone MCP reaches this wording when a run is still in flight in the
  // same process: the orchestrator names superagent_status / superagent_cancel,
  // which this server never registers.
  const owned = toolFailureText(
    new Error('run 20260101T000000-abcd is still active in this process; '
      + 'wait for it with superagent_status or cancel it'),
  )
  assert.match(owned, /还在别的进程里跑/u)
  assert.match(owned, /20260101T000000-abcd/u)
  assert.match(owned, /teamlead_status/u)
  assert.match(owned, /teamlead_cancel/u)
  assert.doesNotMatch(owned, /superagent_/u)
})

test('a damaged state file is explained without the DSH listing tool', () => {
  const damaged = corruptStateError('run-1', '/tmp/state/run-1.json.corrupt-123')
  const text = toolFailureText(damaged)
  assert.match(text, /不是合法 JSON/u)
  assert.match(text, /run-1/u)
  assert.match(text, /\/tmp\/state\/run-1\.json\.corrupt-123/u)
  assert.doesNotMatch(text, /superagent_/u)
})

test('a short run id is not replaced by a placeholder', () => {
  const owned = toolFailureText(new Error('run r1 is already being started by pid 7'))
  assert.match(owned, /\br1\b/u)
  assert.doesNotMatch(owned, /<runId>/u)
})

test('notifications get no response, and unknown methods are reported', async () => {
  const server = createMcpServer({ preflight: noPreflight, runtime: fakeRuntime() })
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/whatever' }), null)
  const ping = await server.handle(rpc('ping'))
  assert.deepEqual(ping.result, {})
  const unknown = await server.handle(rpc('resources/list'))
  assert.equal(unknown.error.code, -32601)
})

test('serveStdio answers newline-delimited requests and survives a broken line', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const chunks = []
  output.on('data', chunk => chunks.push(chunk.toString('utf8')))
  const server = serveStdio({ runtime: fakeRuntime(), input, output, preflight: noPreflight })

  input.write(`${JSON.stringify(rpc('initialize', { protocolVersion: MCP_PROTOCOL_VERSIONS[0] }))}\n`)
  input.write('this is not json\n')
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  input.write(`${JSON.stringify(rpc('tools/call', { name: 'teamlead_list', arguments: {} }, 2))}\n`)

  const lines = () => chunks.join('').split('\n').filter(Boolean)
  const deadline = Date.now() + 3000
  while (lines().length < 3 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await server.quiesce()
  server.close()

  const messages = lines().map(line => JSON.parse(line))
  assert.equal(messages.length, 3, `expected three answers, got ${lines().join(' | ')}`)
  // Answers are matched by id, not by arrival order: a long run may still be
  // waiting while a later request is already answered.
  const initialized = messages.find(message => message.id === 1)
  assert.ok(initialized?.result?.protocolVersion)
  const broken = messages.find(message => message.id === null)
  assert.deepEqual(broken, {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: '这一行不是合法的 JSON' },
  })
  const listed = messages.find(message => message.id === 2)
  assert.match(listed.result.content[0].text, /run-1/u)
})

test('preflight blocks run and resume before any work is created, with an actionable result', async () => {
  for (const tool of ['teamlead_run', 'teamlead_resume']) {
    const runtime = fakeRuntime()
    const verdict = {
      ok: false,
      kind: 'auth',
      reason: '子 agent 没有登录，或登录已失效',
      hint: '在终端运行 claude 完成登录。',
      diagnostic: '401 Unauthorized',
    }
    const handlers = createToolHandlers(runtime, { preflight: async () => verdict })
    const args = tool === 'teamlead_run' ? { goal: '写说明' } : { runId: 'run-1' }
    const result = await handlers[tool](args)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /启动前检查未通过/u)
    assert.match(result.content[0].text, /claude 完成登录/u)
    assert.equal(result.structuredContent.preflight.kind, 'auth')
    assert.equal(runtime.calls.some(call => call[0] === 'start' || call[0] === 'resume'), false)
  }
})

test('preflight can be skipped and an unknown verdict only warns', async () => {
  for (const [verdict, expectedWarning] of [
    [{ ok: true }, false],
    [{ ok: null, diagnostic: 'strange output' }, true],
  ]) {
    const runtime = fakeRuntime()
    const handlers = createToolHandlers(runtime, { preflight: async () => verdict })
    const result = await handlers.teamlead_run({ goal: '继续' })
    assert.ok(runtime.calls.some(call => call[0] === 'start'))
    assert.equal(result.structuredContent.warnings?.length === 1, expectedWarning)
  }

  let probes = 0
  const runtime = fakeRuntime()
  const handlers = createToolHandlers(runtime, { preflight: async () => { probes += 1; return { ok: false } } })
  await handlers.teamlead_run({ goal: '跳过', preflight: false })
  assert.equal(probes, 0)
  assert.ok(runtime.calls.some(call => call[0] === 'start'))
})

test('status and run expose only completed quick answers, before the merged report', async () => {
  const runtime = fakeRuntime()
  runtime.status = async () => ({
    id: 'run-1',
    status: 'running',
    goal: '两个问题',
    subtasks: [
      { key: 'w1', index: 1, title: '直接回答', status: 'completed', quick: true, result: '快速答案' },
      { key: 'w2', index: 2, title: '写文件', status: 'running', quick: false },
    ],
  })
  const handlers = createToolHandlers(runtime, { preflight: noPreflight })
  const status = await handlers.teamlead_status({ runId: 'run-1' })
  assert.deepEqual(status.structuredContent.earlyAnswers, [{
    key: 'w1', index: 1, title: '直接回答', result: '快速答案',
  }])
  assert.match(status.content[0].text, /早期答复/u)
  assert.match(status.content[0].text, /快速答案/u)
  assert.doesNotMatch(status.content[0].text, /合并报告正文/u)

  runtime.status = async () => ({
    id: 'run-1',
    status: 'completed',
    subtasks: [
      { key: 'w1', index: 1, title: '直接回答', status: 'completed', quick: true, result: '快速答案' },
      { key: 'w2', index: 2, title: '写文件', status: 'completed', result: '普通结果' },
    ],
  })
  const finished = await handlers.teamlead_run({ goal: '两个问题' })
  assert.equal(finished.structuredContent.earlyAnswers.length, 1)
  assert.ok(finished.content[0].text.indexOf('快速答案') < finished.content[0].text.indexOf('合并报告正文'))

  runtime.status = async () => ({ id: 'run-1', status: 'running', subtasks: [] })
  const empty = await handlers.teamlead_status({ runId: 'run-1' })
  assert.deepEqual(empty.structuredContent.earlyAnswers, [])
})

test('renderRunText tells a caller how to keep waiting for an active run', () => {
  const text = renderRunText({ id: 'run-9', status: 'running', goal: '跑测试', subtasks: [] })
  assert.match(text, /run run-9  running/u)
  assert.match(text, /teamlead_status/u)
  assert.match(text, /runId=run-9/u)
  // No workspace in the record means no section: an editor model must not be
  // told about isolation it never asked for.
  assert.doesNotMatch(text, /workspace:/u)
})

test('renderRunText shows an object error message instead of [object Object]', () => {
  const text = renderRunText({
    id: 'run-object-error',
    status: 'failed',
    goal: '把网关调用接上',
    error: { message: '网关没有响应' },
    subtasks: [{ index: 1, title: '写说明', status: 'failed', error: { code: 'E1', message: '子任务失败原因' } }],
  })
  assert.doesNotMatch(text, /\[object Object\]/u)
  assert.match(text, /原因：网关没有响应/u)
  assert.match(text, /（子任务失败原因）/u)

  // A string error is already the message; its rendering must not change.
  const plain = renderRunText({ id: 'run-string-error', status: 'failed', goal: 'x', error: '字符串原因', subtasks: [] })
  assert.match(plain, /原因：字符串原因/u)

  // An object without a message still has to read as something.
  const coded = renderRunText({
    id: 'run-coded-error',
    status: 'failed',
    goal: 'x',
    error: { code: 'E2' },
    subtasks: [{ index: 1, title: '写说明', status: 'failed', error: { retryable: false } }],
  })
  assert.doesNotMatch(coded, /\[object Object\]/u)
  assert.match(coded, /原因：E2/u)
  assert.match(coded, /（\{"retryable":false\}）/u)
})

test('renderRunText carries the workspace section a refused merge needs', () => {
  const run = {
    id: '20261218T030303-abcd',
    status: 'completed',
    goal: '合并两份改动',
    createdAt: '2026-12-18T03:03:03.000Z',
    finishedAt: '2026-12-18T03:04:03.000Z',
    subtasks: [{ index: 1, title: '写说明', status: 'completed', result: 'ok' }],
    error: 'worker exited during the merge step',
    workspace: {
      mode: 'git-worktree',
      base: '/repo',
      root: '/repo/.superagent/worktrees',
      merges: [{
        index: 1,
        status: 'blocked-credentials',
        files: ['.env'],
        branch: 'superagent/run-w1',
        dir: '/repo/.superagent/worktrees/run/w1',
      }],
    },
  }

  const text = renderRunText(run, '合并报告正文')
  // Same wording as the CLI and the DSH plugin: one owner for the sentence.
  assert.match(text, /workspace: \[1\] 拒绝合并/u)
  assert.match(text, /\.env/u)
  assert.match(text, /superagent\/run-w1/u)
  assert.match(text, /git -C "\/repo" merge --no-ff superagent\/run-w1/u)
  assert.ok(
    text.indexOf('拒绝合并') < text.indexOf('--- 合并报告 ---'),
    `the workspace section must come before the report:\n${text}`,
  )
  // The structured result stays as it was; the section is text only.
  assert.equal(Object.hasOwn(summarizeRun(run), 'workspace'), false)
})

test('renderRunText warns that a completed run still has an unapplied answer', () => {
  const base = {
    id: 'run-10',
    status: 'completed',
    goal: '按答复重新汇总',
    subtasks: [{ index: 1, title: '写说明', status: 'completed', result: 'ok' }],
  }
  // No followup means the text keeps its current shape.
  const clean = renderRunText(base, '合并报告正文')
  assert.doesNotMatch(clean, /还没用上/u)
  // An answer whose reopen failed leaves `appliedAt` empty on a `completed` run.
  const pending = { ...base, followups: [{ kind: 'answer', attentionId: 'q1', text: '选 B', appliedAt: null }] }
  const text = renderRunText(pending, '合并报告正文')
  assert.match(text, /有一个答复还没用上，下次 resume 会重新汇总（可能产生调用）。/u)
  assert.ok(text.indexOf('还没用上') < text.indexOf('--- 合并报告 ---'))
  // A pending followup on an active run is normal and must not be reported.
  assert.doesNotMatch(renderRunText({ ...pending, status: 'running' }), /还没用上/u)
})

test('teamlead_status keeps its structured keys while the text gains the warning', async () => {
  const runtime = fakeRuntime()
  const run = {
    id: 'run-1',
    status: 'completed',
    goal: '按答复重新汇总',
    subtasks: [{ index: 1, title: '写说明', status: 'completed', result: 'ok' }],
    followups: [{ kind: 'answer', attentionId: 'q1', appliedAt: null }],
  }
  runtime.status = async () => run
  const handlers = createToolHandlers(runtime, { preflight: noPreflight })
  const response = await handlers.teamlead_status({ runId: 'run-1' })
  assert.match(response.content[0].text, /还没用上/u)
  // 结构不变：同一组键、同一份摘要。
  assert.deepEqual(Object.keys(response.structuredContent), ['run', 'report', 'earlyAnswers'])
  assert.deepEqual(response.structuredContent.run, summarizeRun(run))
})
