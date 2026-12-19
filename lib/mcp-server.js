/**
 * Model Context Protocol server for a standalone run.
 *
 * Editors (Claude Code, Cursor, anything that speaks MCP) can only call tools,
 * so the runtime surface has to become one: start, status, list, report and
 * cancel. The protocol is newline-delimited JSON-RPC 2.0 over stdin/stdout, and
 * this module implements only the subset a tool server needs — no resources, no
 * prompts, no sampling.
 *
 * `createMcpServer` stays free of process globals so tests can drive it with a
 * fake runtime; `serveStdio` owns the transport.
 *
 * @module teamlead/mcp-server
 */
import { classifyError, errorText } from './errors.js'
import { hasUnappliedAnswer } from './orchestrator.js'
import { TERMINAL_STATUSES } from './store.js'
import { formatPreflightFailure, preflightWorker } from './worker-preflight.js'
import { describeWorkspace } from './workspace.js'

/** Protocol versions this server can answer; the newest comes first. */
export const MCP_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05'])

/** Name reported in `serverInfo`. */
export const SERVER_NAME = 'teamlead'

const MAX_WAIT_SECONDS = 3600
const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100

/** The run record as a tool result should show it; full worker output stays out. */
export function summarizeRun(run) {
  const subtasks = Array.isArray(run?.subtasks) ? run.subtasks : []
  const finished = subtasks.filter(item => item.status === 'completed' || item.status === 'verified').length
  return {
    id: run?.id ?? null,
    status: run?.status ?? null,
    goal: run?.goal ?? '',
    createdAt: run?.createdAt ?? null,
    finishedAt: run?.finishedAt ?? null,
    error: run?.error ?? null,
    subtasks: {
      total: subtasks.length,
      finished,
      items: subtasks.map(item => ({
        index: item.index ?? null,
        title: item.title ?? '',
        status: item.status ?? null,
        error: item.error ?? null,
      })),
    },
  }
}

/** Completed quick answers, in plan order; ordinary workers are not early answers. */
export function collectEarlyAnswers(run) {
  const items = Array.isArray(run?.subtasks) ? run.subtasks : []
  const seen = new Set()
  const answers = []
  for (const item of items) {
    if (!item?.quick || item.status !== 'completed' || typeof item.result !== 'string' || !item.result.trim()) continue
    const key = item.key ?? `w${item.index ?? answers.length + 1}`
    if (seen.has(key)) continue
    seen.add(key)
    answers.push({ key, index: item.index ?? null, title: item.title ?? '', result: item.result.trim() })
  }
  return answers
}

/** Append quick answers before the final report so a slow worker cannot hide them. */
function withEarlyAnswers(lines, earlyAnswers) {
  if (!earlyAnswers.length) return lines
  lines.push('', '--- 早期答复 ---')
  for (const answer of earlyAnswers) {
    lines.push(`[${answer.index ?? '?'}] ${answer.title}`)
    lines.push(answer.result)
  }
  return lines
}

/** One run as the text a person or model reads in the transcript. */
export function renderRunText(run, report = null, earlyAnswers = collectEarlyAnswers(run)) {
  const summary = summarizeRun(run)
  const lines = [`run ${summary.id}  ${summary.status}`]
  if (summary.goal) lines.push(`目标：${summary.goal}`)
  if (summary.subtasks.total > 0) {
    lines.push(`子任务：${summary.subtasks.finished}/${summary.subtasks.total} 完成`)
    for (const item of summary.subtasks.items) {
      const error = item.error ? `（${errorText(item.error)}）` : ''
      lines.push(`- ${item.index ?? '?'}. [${item.status ?? 'unknown'}] ${item.title}${error}`)
    }
  }
  if (summary.error) lines.push(`原因：${errorText(summary.error)}`)
  // `completed` can still hide an answer whose reopen failed; the caller needs
  // to know resume has work left before it treats the report as final.
  if (summary.status === 'completed' && hasUnappliedAnswer(run)) {
    lines.push('有一个答复还没用上，下次 resume 会重新汇总（可能产生调用）。')
  }
  lines.push(...describeWorkspace(run?.workspace))
  if (!TERMINAL_STATUSES.has(summary.status)) {
    lines.push(`还没跑完。用 teamlead_status，runId=${summary.id}，再带 waitSeconds 继续等。`)
  }
  else if (!report) lines.push('这次运行没有留下合并报告。')
  withEarlyAnswers(lines, earlyAnswers)
  if (report) lines.push('', '--- 合并报告 ---', report)
  return lines.join('\n')
}

const TOOLS = Object.freeze([
  Object.freeze({
    name: 'teamlead_run',
    title: '让几个子 agent 并行完成一个目标',
    description: '把一个目标拆成可并行的子任务，交给已安装的 agent 命令去执行，最后合并成一份报告。'
      + '立刻返回 runId；要直接等结果就传 waitSeconds。多工作流、跨文件或长任务优先使用；小问答和单次小编辑直接做。'
      + '运行中可从 earlyAnswers 读取已完成的 quick 答复。',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '一句话说清要完成的活。' },
        maxSubtasks: { type: 'integer', minimum: 1, maximum: 16, description: '最多拆成几个子任务。' },
        waitSeconds: { type: 'number', minimum: 0, maximum: MAX_WAIT_SECONDS, description: '等多久再返回；0 表示立刻返回。' },
        preflight: { type: 'boolean', description: '启动前检查子 agent 登录/网关/额度，默认 true；已知不可用时不创建运行。' },
      },
      required: ['goal'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'teamlead_status',
    title: '查看一次运行的进度',
    description: '按 runId 查看状态；waitSeconds 大于 0 时等到结束或超时。运行中也会返回已完成的 quick 早期答复。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'teamlead_run 返回的运行 id。' },
        waitSeconds: { type: 'number', minimum: 0, maximum: MAX_WAIT_SECONDS, description: '最多等多少秒。' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'teamlead_resume',
    title: '接着跑一次被中断的运行',
    description: '进程被杀掉、运行停在半路时，用 runId 接手，从记录下来的计划继续。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '被中断的运行 id。' },
        waitSeconds: { type: 'number', minimum: 0, maximum: MAX_WAIT_SECONDS, description: '最多等多少秒。' },
        preflight: { type: 'boolean', description: '恢复前检查子 agent，默认 true；仅在已知失败时阻止恢复。' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'teamlead_list',
    title: '列出最近的运行',
    description: '按时间倒序列出运行，包含状态和子任务完成数。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, description: '最多列几条，默认 20。' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'teamlead_report',
    title: '取回合并报告',
    description: '只取一次运行最后生成的合并报告。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行 id。' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'teamlead_cancel',
    title: '取消一次运行',
    description: '停止还在跑的子任务，并把这次运行标记为取消。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行 id。' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  }),
])

/** Every tool name in declaration order. */
export const MCP_TOOL_NAMES = Object.freeze(TOOLS.map(tool => tool.name))

class ArgumentError extends Error {}

/** Run id as written in an error message, when the error does not carry one. */
const RUN_IN_MESSAGE = /\brun ([0-9A-Za-z][0-9A-Za-z-]{0,63})\b/u

/**
 * Rewrite the run-state errors whose next step belongs to another surface.
 *
 * `unknownRunError`, the ownership error and `corruptStateError` are written for
 * the DSH plugin, so they tell the caller to call `superagent_list` /
 * `superagent_cancel`. This server exposes `teamlead_*` tools, and an editor
 * model cannot call a tool it does not have; the id and the condition are kept,
 * the tool names are not.
 *
 * Conditions come from `classifyError` rather than a second set of patterns:
 * the run-owned wording already has three variants (a state file, a start in
 * progress, a run still active in the current process), and two copies drift.
 *
 * @param {unknown} error - whatever the runtime threw.
 * @returns {string} one actionable sentence for a `teamlead_*` caller.
 */
export function toolFailureText(error) {
  const detail = String(error?.message ?? error ?? '')
  const kind = classifyError(error).id
  if (error?.code === 'unknown-run' || /^unknown run\b/iu.test(detail)) {
    const runId = error?.runId
      ?? (/^unknown run ([^;\s]+)/u.exec(detail) ?? [])[1]
      ?? ''
    return `没有找到运行 ${runId}。用 teamlead_list 看有哪些运行记录；`
      + '如果这次 run 是在别的状态目录启动的，检查启动这个服务时的 --state-dir。'
  }
  if (kind === 'run-owned') {
    const runId = error?.runId ?? (RUN_IN_MESSAGE.exec(detail) ?? [])[1] ?? '<runId>'
    return `运行 ${runId} 还在别的进程里跑，这里接着跑会把同样的子任务跑两遍。`
      + `用 teamlead_status 看进度，或先 teamlead_cancel；等它结束后再 teamlead_resume。`
  }
  if (error?.code === 'corrupt-state' || kind === 'corrupt') {
    const path = error?.quarantinedPath
    return `运行 ${error?.runId ?? ''} 的状态文件不是合法 JSON，无法读取`
      + `${path ? `；原文件已保留在 ${path}` : ''}。检查后删除这个文件，其它运行不受影响。`
  }
  return detail
}

function requiredString(args, key) {
  const value = args?.[key]
  if (typeof value !== 'string' || !value.trim()) throw new ArgumentError(`缺少参数 ${key}`)
  return value.trim()
}

function boundedNumber(value, fallback, min, max, key) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new ArgumentError(`${key} 需要在 ${min} 到 ${max} 之间`)
  }
  return number
}

function textResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent ? { structuredContent } : {}),
  }
}

/**
 * Build the tool handlers. `runtime` is the object `createStandaloneRuntime`
 * returns, but any object with the same five methods works.
 */
export function createToolHandlers(runtime, options = {}) {
  const preflight = options.preflight ?? preflightWorker
  const preflightOptions = options.preflightOptions ?? {}

  function wantsPreflight(args) {
    if (args.preflight === undefined) return true
    if (typeof args.preflight !== 'boolean') throw new ArgumentError('preflight 需要 true 或 false')
    return args.preflight
  }

  async function checkWorker(args) {
    if (!wantsPreflight(args)) return { blocked: null, warning: null }
    const verdict = await preflight(preflightOptions)
    if (verdict?.ok === false) return { blocked: verdict, warning: null }
    if (verdict?.ok === null) {
      return { blocked: null, warning: `预检没有得到明确结果（${verdict.diagnostic || '无输出'}），继续尝试。` }
    }
    return { blocked: null, warning: null }
  }

  function blockedResult(verdict) {
    return {
      ...textResult(formatPreflightFailure(verdict), {
        run: null,
        report: null,
        earlyAnswers: [],
        preflight: verdict,
      }),
      isError: true,
    }
  }

  /** Re-read one run and attach its report only once it can no longer change. */
  async function snapshot(runId, waitSeconds) {
    const run = await runtime.status(runId, waitSeconds)
    const report = TERMINAL_STATUSES.has(run.status) ? await runtime.report(runId) : null
    const earlyAnswers = collectEarlyAnswers(run)
    return { run, report, earlyAnswers }
  }

  function runResult(run, report, earlyAnswers, extra = {}) {
    const warnings = extra.warnings?.filter(Boolean) ?? []
    const text = [
      ...warnings,
      renderRunText(run, report, earlyAnswers),
    ].join('\n')
    return textResult(text, {
      run: summarizeRun(run),
      report,
      earlyAnswers,
      ...(warnings.length ? { warnings } : {}),
      ...(extra.preflight ? { preflight: extra.preflight } : {}),
    })
  }

  return {
    async teamlead_run(args = {}) {
      const goal = requiredString(args, 'goal')
      const waitSeconds = boundedNumber(args.waitSeconds, 0, 0, MAX_WAIT_SECONDS, 'waitSeconds')
      const maxSubtasks = args.maxSubtasks === undefined || args.maxSubtasks === null
        ? null
        : boundedNumber(args.maxSubtasks, null, 1, 16, 'maxSubtasks')
      const check = await checkWorker(args)
      if (check.blocked) return blockedResult(check.blocked)
      const started = await runtime.start(goal, {
        ...(maxSubtasks ? { overrides: { maxSubtasks } } : {}),
      })
      // `start` returns the queued record; one re-read is what tells the caller
      // whether a fast run already finished.
      const { run, report, earlyAnswers } = await snapshot(started.id, waitSeconds)
      return runResult(run, report, earlyAnswers, { warnings: [check.warning] })
    },

    async teamlead_status(args = {}) {
      const runId = requiredString(args, 'runId')
      const waitSeconds = boundedNumber(args.waitSeconds, 0, 0, MAX_WAIT_SECONDS, 'waitSeconds')
      const { run, report, earlyAnswers } = await snapshot(runId, waitSeconds)
      return runResult(run, report, earlyAnswers)
    },

    async teamlead_resume(args = {}) {
      const runId = requiredString(args, 'runId')
      const waitSeconds = boundedNumber(args.waitSeconds, 0, 0, MAX_WAIT_SECONDS, 'waitSeconds')
      const check = await checkWorker(args)
      if (check.blocked) return blockedResult(check.blocked)
      const resumed = await runtime.resume(runId)
      const { run, report, earlyAnswers } = await snapshot(resumed?.id ?? runId, waitSeconds)
      return runResult(run, report, earlyAnswers, { warnings: [check.warning] })
    },

    async teamlead_list(args = {}) {
      const limit = boundedNumber(args.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT, 'limit')
      const runs = (await runtime.list()).slice(0, limit)
      const items = runs.map(run => summarizeRun(run))
      const text = items.length === 0
        ? '还没有运行记录。'
        : items.map(item => {
          const progress = item.subtasks.total > 0 ? `  ${item.subtasks.finished}/${item.subtasks.total} 子任务完成` : ''
          return `${item.id}  ${item.status}${progress}${item.goal ? `  ${item.goal}` : ''}`
        }).join('\n')
      return textResult(text, { runs: items })
    },

    async teamlead_report(args = {}) {
      const runId = requiredString(args, 'runId')
      const run = await runtime.status(runId, 0)
      const report = await runtime.report(runId)
      const text = report ?? `${run.id} 还没有合并报告（状态 ${run.status}）。`
      return textResult(text, { run: summarizeRun(run), report })
    },

    async teamlead_cancel(args = {}) {
      const runId = requiredString(args, 'runId')
      const run = await runtime.cancel(runId)
      const current = run ?? await runtime.status(runId, 0)
      return textResult(renderRunText(current), { run: summarizeRun(current) })
    },
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

/**
 * The protocol half. `handle` takes one decoded JSON-RPC message and returns the
 * response to write, or null for a notification.
 */
export function createMcpServer({ runtime, serverInfo = {}, preflight, preflightOptions } = {}) {
  if (!runtime) throw new Error('createMcpServer needs a runtime')
  const handlers = createToolHandlers(runtime, { preflight, preflightOptions })
  const info = {
    name: serverInfo.name ?? SERVER_NAME,
    version: serverInfo.version ?? '0.0.0',
  }

  function initialize(params) {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
    return {
      protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: info,
      instructions: '用 teamlead_run 把目标交给几个子 agent；用 teamlead_status 看进度，teamlead_report 取报告。'
        + '进程被杀掉后，用 teamlead_resume 接着跑。运行目录就是启动这个服务时所在的目录。',
    }
  }

  async function callTool(params) {
    const name = params?.name
    if (typeof name !== 'string' || !name) return rpcError(null, -32602, 'tools/call 需要 name')
    const handler = handlers[name]
    if (!handler) return rpcError(null, -32602, `未知工具 ${name}；可用：${MCP_TOOL_NAMES.join(', ')}`)
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {}
    try {
      return { result: await handler(args) }
    } catch (error) {
      if (error instanceof ArgumentError) {
        return { result: { content: [{ type: 'text', text: error.message }], isError: true } }
      }
      return { result: { content: [{ type: 'text', text: toolFailureText(error) }], isError: true } }
    }
  }

  async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return rpcError(null, -32600, '需要一条 JSON-RPC 对象')
    }
    if (message.jsonrpc !== '2.0') return rpcError(message.id, -32600, 'jsonrpc 必须是 "2.0"')
    const isNotification = !Object.hasOwn(message, 'id')
    if (typeof message.method !== 'string' || !message.method) {
      return isNotification ? null : rpcError(message.id, -32600, '缺少 method')
    }
    const id = isNotification ? null : message.id
    try {
      switch (message.method) {
        case 'initialize':
          return { jsonrpc: '2.0', id, result: initialize(message.params) }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null
        case 'ping':
          return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
        case 'tools/call': {
          if (isNotification) {
            // A notification has nowhere to report a result; the work still runs.
            await callTool(message.params)
            return null
          }
          const outcome = await callTool(message.params)
          return outcome.error
            ? rpcError(id, outcome.error.code, outcome.error.message)
            : { jsonrpc: '2.0', id, result: outcome.result }
        }
        default:
          return isNotification ? null : rpcError(id, -32601, `不支持的方法 ${message.method}`)
      }
    } catch (error) {
      return isNotification ? null : rpcError(id, -32603, `${error?.message ?? error}`)
    }
  }

  return { handle, tools: TOOLS, serverInfo: info }
}

/**
 * Read newline-delimited JSON-RPC from `input` and write answers to `output`.
 * Nothing else may write to that stream: a stray log line would corrupt the
 * protocol, so callers pass diagnostics through `log` (stderr) instead.
 */
export function serveStdio({
  runtime,
  input = process.stdin,
  output = process.stdout,
  serverInfo = {},
  log = () => {},
  preflight,
  preflightOptions,
} = {}) {
  const server = createMcpServer({ runtime, serverInfo, preflight, preflightOptions })
  const pending = new Set()
  let buffer = ''
  let closed = false

  const write = message => {
    if (!message || closed) return
    try {
      output.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      log(`cannot write a response: ${error?.message ?? error}`)
    }
  }

  const dispatch = async line => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      write(rpcError(null, -32700, '这一行不是合法的 JSON'))
      return
    }
    write(await server.handle(message))
  }

  const drain = line => {
    if (!line.trim()) return
    const task = dispatch(line).catch(error => log(`request failed: ${error?.message ?? error}`))
    pending.add(task)
    task.finally(() => pending.delete(task))
  }

  const onData = chunk => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      drain(line)
    }
  }

  const onEnd = () => {
    if (buffer.trim()) {
      const line = buffer
      buffer = ''
      drain(line)
    }
  }

  input.setEncoding?.('utf8')
  input.on('data', onData)
  input.on('end', onEnd)
  // A client that disconnects mid-answer closes the pipe; that must end this
  // process quietly instead of surfacing as an unhandled stream error.
  output.on?.('error', error => log(`the response stream closed: ${error?.message ?? error}`))

  return {
    server,
    /** Stop reading; answers already in flight may still be written. */
    close() {
      closed = true
      input.off?.('data', onData)
      input.off?.('end', onEnd)
    },
    /** Resolve once every request read so far has been answered. */
    async quiesce() {
      while (pending.size > 0) await Promise.all([...pending])
    },
  }
}
