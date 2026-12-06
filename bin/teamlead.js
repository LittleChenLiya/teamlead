#!/usr/bin/env node
/**
 * `teamlead` — run a goal through several child agents without a host.
 *
 * Same engine the DSH plugin uses; the difference is where the children come
 * from. Here a CLI you already have (`claude`, `codex`) is the worker backend,
 * and run state lives under `~/.teamlead/state` unless you point it elsewhere.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_PRESETS, createAgentCli, parseEnvAssignments, resolveAgentPreset } from '../lib/agent-cli.js'
import { resolveConfig } from '../lib/index.js'
import { TERMINAL_STATUSES } from '../lib/store.js'
import { createStandaloneRuntime, resolveStandaloneStateDir } from '../lib/standalone.js'
import { runMcp } from './teamlead-mcp.js'

const USAGE = `用法：teamlead <命令> [参数]

  teamlead run "<目标>"        拆解目标、并行执行，最后打印合并报告
  teamlead status <runId>      查看一次运行；加 --wait <秒> 等到结束
  teamlead list                列出最近的运行
  teamlead report <runId>      只打印合并报告
  teamlead cancel <runId>      取消还在跑的运行
  teamlead resume <runId>      接着跑一次被中断的运行
  teamlead mcp                 作为 MCP 服务运行，供 Claude Code / Cursor 调用
  teamlead doctor              检查当前用的是哪个 agent 命令、状态存在哪

run 的选项：
  --backend <名字>    子 agent 用哪个已安装的命令（claude / codex / opencode，默认 claude）
  --agent-command <命令>  自定义子 agent 命令：从 stdin 读 prompt，把答案写到 stdout；
                      命令里写 {prompt_file} 时改成读 teamlead 写好的临时文件
  --agent-env K=V     给子 agent 多带一个环境变量（可重复，K=V 写在一起）
  --cwd <目录>        这次运行的工作目录（默认当前目录）
  --state-dir <目录>  运行状态存哪（默认 ~/.teamlead/state）
  --model <名字>      记录在用量里，不传给命令本身
  --max-subtasks <n>  最多拆几个子任务
  --wait <秒>         等待上限（默认 3600）
  --no-preflight      跳过启动前的子 agent 连通性检查
  --json              输出运行记录本身，方便脚本处理

说明：子 agent 的输出会写进状态目录；报告正文在运行记录里，也能用 report 单独取。
标了 quick 的子任务完成后会先打印早期答复，合并报告在结束时打印。`

const DEFAULT_WAIT_SECONDS = 3600
/** How often the CLI looks for a finished quick subtask while it waits. */
const EARLY_POLL_SECONDS = 5
/** The probe answer is one word; a slow model is still worth waiting for. */
const PREFLIGHT_TIMEOUT_MS = 90 * 1000
const PREFLIGHT_PROMPT = '这是一次连通性检查。请只回复 OK 两个字符，不要调用工具，不要读写文件。'

function valueOf(argv, index, flag) {
  const value = argv[index]
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`${flag} 需要一个值`)
  }
  return value
}

class UsageError extends Error {}

export function parseArgs(argv) {
  const options = {
    command: null,
    goal: '',
    runId: null,
    backend: null,
    agentCommand: null,
    agentEnv: [],
    cwd: null,
    stateDir: null,
    model: null,
    maxSubtasks: null,
    waitSeconds: DEFAULT_WAIT_SECONDS,
    preflight: true,
    json: false,
    help: false,
  }
  const rest = [...argv]
  while (rest.length > 0) {
    const arg = rest.shift()
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--no-preflight') {
      options.preflight = false
      continue
    }
    if (arg === '--backend') {
      options.backend = valueOf(rest, 0, '--backend')
      rest.shift()
      continue
    }
    if (arg === '--agent-command') {
      options.agentCommand = valueOf(rest, 0, '--agent-command')
      rest.shift()
      continue
    }
    if (arg === '--agent-env') {
      options.agentEnv.push(valueOf(rest, 0, '--agent-env'))
      rest.shift()
      continue
    }
    if (arg === '--cwd') {
      options.cwd = valueOf(rest, 0, '--cwd')
      rest.shift()
      continue
    }
    if (arg === '--state-dir') {
      options.stateDir = valueOf(rest, 0, '--state-dir')
      rest.shift()
      continue
    }
    if (arg === '--model') {
      options.model = valueOf(rest, 0, '--model')
      rest.shift()
      continue
    }
    if (arg === '--max-subtasks') {
      const raw = valueOf(rest, 0, '--max-subtasks')
      rest.shift()
      const number = Number(raw)
      if (!Number.isInteger(number) || number < 1) throw new UsageError('--max-subtasks 需要正整数')
      options.maxSubtasks = number
      continue
    }
    if (arg === '--wait') {
      const raw = valueOf(rest, 0, '--wait')
      rest.shift()
      const number = Number(raw)
      if (!Number.isFinite(number) || number < 0) throw new UsageError('--wait 需要非负秒数')
      options.waitSeconds = number
      continue
    }
    if (arg.startsWith('--')) throw new UsageError(`未知参数 ${arg}`)
    if (!options.command) {
      options.command = arg
      continue
    }
    if (!options.goal && options.command === 'run') {
      options.goal = arg
      continue
    }
    if (!options.runId) {
      options.runId = arg
      continue
    }
    throw new UsageError(`多出来的参数：${arg}`)
  }
  return options
}

function statusLine(run) {
  const parts = [run.id, run.status]
  const subtasks = Array.isArray(run.subtasks) ? run.subtasks : []
  if (subtasks.length > 0) {
    const done = subtasks.filter(item => item.status === 'completed' || item.status === 'verified').length
    parts.push(`${done}/${subtasks.length} 子任务完成`)
  }
  if (run.error) parts.push(run.error)
  return parts.join('  ')
}

function terminalExitCode(status) {
  if (status === 'completed') return 0
  if (status === 'cancelled') return 130
  return 1
}

/** Actionable first step per backend when the probe fails. */
const BACKEND_FIXES = {
  claude: '在终端运行 claude 完成登录，或设置 ANTHROPIC_API_KEY 后重试。',
  codex: '先打开 Codex++ 客户端并保持运行（它提供本地网关），或运行 codex login 登录。',
  opencode: '运行 opencode auth login 登录；免费额度用尽时等额度恢复，或换 --backend codex。',
}

/**
 * The failures worth stopping for, matched on what the CLI prints.
 *
 * Ordered by what the message is about: a 502 that also says "forbidden" is a
 * gateway problem, not a bad credential. Anything unmatched is a guess, and a
 * guess must not stop a run that might work.
 */
const FAILURE_PATTERNS = [
  {
    kind: 'missing',
    pattern: /cannot run|not found|enoent|not recognized|不是内部或外部命令|无法将/u,
    reason: '找不到子 agent 命令',
  },
  {
    kind: 'gateway',
    pattern: /\b50[234]\b|upstream|bad gateway|econnrefused|connection refused|fetch failed|network error|socket hang up|econnreset/u,
    reason: '连不上子 agent 的模型网关',
  },
  {
    kind: 'auth',
    pattern: /\b40[13]\b|unauthorized|forbidden|not logged ?in|not authenticated|authentication|invalid api key|login required|please log ?in/u,
    reason: '子 agent 没有登录，或登录已失效',
  },
  {
    kind: 'quota',
    pattern: /quota|usage limit|rate limit|\b429\b|insufficient|exceeded your/u,
    reason: '子 agent 的额度用完了',
  },
]

/**
 * Classify a child's failure text into a cause a user can act on.
 *
 * @param {string} diagnostic - what the backend printed.
 * @returns {{ kind: string, reason: string } | null} cause, or null when unknown.
 */
export function classifyWorkerFailure(diagnostic) {
  const text = String(diagnostic ?? '').toLowerCase()
  if (!text) return null
  for (const entry of FAILURE_PATTERNS) {
    if (entry.pattern.test(text)) return { kind: entry.kind, reason: entry.reason }
  }
  return null
}

function backendHint(backend) {
  const known = backend && Object.hasOwn(AGENT_PRESETS, backend) ? backend : null
  return BACKEND_FIXES[known] ?? '运行 teamlead doctor 查看可用的子 agent 命令，用 --backend 指定一个。'
}

/**
 * Ask the backend one tiny question before a run is created.
 *
 * A missing login, a closed gateway, or an exhausted quota otherwise surfaces
 * five minutes into a run as a failed subtask. The probe costs one short model
 * call; a probe that times out or fails for an unknown reason only warns,
 * because an unreadable failure is not proof the run would fail.
 *
 * @param {object} [options]
 * @param {string | null} [options.backend] - named backend to probe.
 * @param {object} [options.preset] - backend descriptor instead of a name; used by tests.
 * @param {NodeJS.ProcessEnv} [options.env] - environment the child inherits.
 * @param {string} [options.cwd] - directory the probe child starts in.
 * @param {number} [options.timeoutMs] - probe timeout.
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{ ok: true } | { ok: false, kind: string, reason: string, hint: string, diagnostic: string } | { ok: null, diagnostic: string }>}
 */
export async function preflightWorker(options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  let agent
  try {
    agent = createAgentCli({
      backend: options.backend ?? null,
      preset: options.preset,
      env,
      cwd,
      timeoutMs: options.timeoutMs ?? PREFLIGHT_TIMEOUT_MS,
      log: options.log,
    })
  } catch (error) {
    return {
      ok: false,
      kind: 'missing',
      reason: error?.message ?? String(error),
      hint: backendHint(options.backend ?? null),
      diagnostic: '',
    }
  }
  const handle = await agent.spawnChild({ prompt: PREFLIGHT_PROMPT, label: 'preflight', cwd })
  try {
    const result = await handle.result
    if (result.stopReason === 'completed') return { ok: true }
    const diagnostic = String(result.diagnostic ?? '').trim().slice(0, 200)
    const failure = classifyWorkerFailure(diagnostic)
    if (!failure) return { ok: null, diagnostic }
    return { ok: false, ...failure, hint: backendHint(options.backend ?? null), diagnostic }
  } finally {
    await handle.dispose()
  }
}

async function waitForTerminal(runtime, runId, seconds) {
  let run = await runtime.status(runId, seconds)
  // `status` also waits when the run is already terminal, so a short recheck is
  // enough to pick up the final report write.
  if (!TERMINAL_STATUSES.has(run.status)) {
    run = await runtime.status(runId, 0)
  }
  return run
}

/**
 * Wait for the end of a run, printing each quick subtask as it finishes.
 *
 * A quick subtask is the answer to a direct question, so waiting for the merged
 * report hides it behind the slowest file-writing worker. The status poll is
 * the same one `status` uses; only the printing is new.
 */
async function waitForTerminalStreaming(runtime, runId, seconds) {
  const deadline = Date.now() + Math.max(0, seconds) * 1000
  const shown = new Set()
  const showQuick = run => {
    for (const subtask of run?.subtasks ?? []) {
      if (!subtask.quick || subtask.status !== 'completed' || !subtask.result) continue
      const key = subtask.key ?? `w${subtask.index}`
      if (shown.has(key)) continue
      shown.add(key)
      process.stdout.write(`\n[teamlead] 早期答复 · ${subtask.title}\n${subtask.result}\n`)
    }
  }
  let run = await runtime.status(runId, 0)
  while (!TERMINAL_STATUSES.has(run.status)) {
    const remaining = Math.ceil((deadline - Date.now()) / 1000)
    if (remaining <= 0) break
    run = await runtime.status(runId, Math.min(EARLY_POLL_SECONDS, remaining))
    showQuick(run)
  }
  // A run can finish between two polls; showing the answer from the final read
  // is better than dropping it just because the last tick came too late.
  showQuick(run)
  return run
}

async function main(argv) {
  // The MCP server owns stdin and has its own flag set, so it never goes
  // through the parser that expects a goal or a run id.
  if (argv[0] === 'mcp') return runMcp(argv.slice(1))
  const options = parseArgs(argv)
  if (options.help || !options.command) {
    process.stdout.write(`${USAGE}\n`)
    return options.command ? 0 : 2
  }
  if (options.command === 'doctor') return runDoctor(options)

  let agentEnv = {}
  try {
    agentEnv = parseEnvAssignments(options.agentEnv)
  } catch (error) {
    throw new UsageError(error.message)
  }

  const env = { ...process.env, ...agentEnv }
  // A custom command is written by hand and its failure text is unreadable, so
  // it is probed only by the run itself; a named backend is what has a login to
  // check and a gateway that can be closed.
  if ((options.command === 'run' || options.command === 'resume')
    && options.preflight && !options.agentCommand) {
    const verdict = await preflightWorker({
      backend: options.backend,
      env,
      cwd: path.resolve(options.cwd ?? process.cwd()),
      log: message => process.stderr.write(`[teamlead] ${message}\n`),
    })
    if (verdict.ok === false) {
      process.stderr.write(`[teamlead] 子 agent 预检失败：${verdict.reason}\n`)
      process.stderr.write(`[teamlead] ${verdict.hint}\n`)
      process.stderr.write('[teamlead] 修好后重试；不想检查就加 --no-preflight。\n')
      return 1
    }
    if (verdict.ok === null) {
      process.stderr.write(`[teamlead] 预检没有得到明确结果（${verdict.diagnostic}），继续尝试。\n`)
    }
  }

  const runtime = await createStandaloneRuntime({
    config: resolveConfig({ ...(options.maxSubtasks ? { maxSubtasks: options.maxSubtasks } : {}) }),
    stateDir: options.stateDir ?? undefined,
    cwd: options.cwd ?? process.cwd(),
    backend: options.backend ?? undefined,
    commandLine: options.agentCommand ?? undefined,
    model: options.model ?? undefined,
    env,
    log: message => process.stderr.write(`[teamlead] ${message}\n`),
  }).init()

  if (options.command === 'run') {
    if (!options.goal.trim()) throw new UsageError('run 需要目标，例如：teamlead run "把 README 翻译成英文"')
    const started = await runtime.start(options.goal, {
      ...(options.maxSubtasks ? { overrides: { maxSubtasks: options.maxSubtasks } } : {}),
    })
    process.stderr.write(`[teamlead] 已开始 ${started.id}\n`)
    // JSON output is parsed by scripts, so the early answers must not join it.
    const run = options.json || options.waitSeconds <= 0
      ? await waitForTerminal(runtime, started.id, options.waitSeconds)
      : await waitForTerminalStreaming(runtime, started.id, options.waitSeconds)
    return printRun(runtime, run, options)
  }

  if (options.command === 'status') {
    if (!options.runId) throw new UsageError('status 需要 runId')
    const run = await runtime.status(options.runId, options.waitSeconds)
    return printRun(runtime, run, options)
  }

  if (options.command === 'resume') {
    if (!options.runId) throw new UsageError('resume 需要 runId')
    const resumed = await runtime.resume(options.runId)
    process.stderr.write(`[teamlead] 已接手 ${resumed.id}\n`)
    const run = await waitForTerminal(runtime, resumed.id, options.waitSeconds)
    return printRun(runtime, run, options)
  }

  if (options.command === 'list') {
    const runs = await runtime.list()
    if (options.json) {
      process.stdout.write(`${JSON.stringify(runs, null, 2)}\n`)
      return 0
    }
    if (runs.length === 0) {
      process.stdout.write('还没有运行记录。\n')
      return 0
    }
    for (const run of runs.slice(0, 20)) process.stdout.write(`${statusLine(run)}\n`)
    return 0
  }

  if (options.command === 'report') {
    if (!options.runId) throw new UsageError('report 需要 runId')
    const text = await runtime.report(options.runId)
    process.stdout.write(text ? `${text}\n` : '这次运行还没有报告。\n')
    return text ? 0 : 1
  }

  if (options.command === 'cancel') {
    if (!options.runId) throw new UsageError('cancel 需要 runId')
    const run = await runtime.cancel(options.runId)
    process.stdout.write(`${statusLine(run ?? { id: options.runId, status: 'cancelled' })}\n`)
    return 0
  }

  throw new UsageError(`未知命令 ${options.command}`)
}

async function printRun(runtime, run, options) {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(run, null, 2)}\n`)
    return terminalExitCode(run.status)
  }
  process.stdout.write(`${statusLine(run)}\n`)
  if (run.error) process.stdout.write(`原因：${run.error}\n`)
  if (terminalExitCode(run.status) !== 0 && options.waitSeconds <= 0) {
    process.stdout.write('还在跑。用 teamlead status <runId> --wait 600 继续等。\n')
    return 0
  }
  const report = await runtime.report(run.id)
  if (report) process.stdout.write(`\n${report}\n`)
  return terminalExitCode(run.status)
}

async function runDoctor(options) {
  const stateDir = resolveStandaloneStateDir(options.stateDir)
  process.stdout.write(`状态目录：${stateDir}\n`)
  for (const [name, preset] of Object.entries(AGENT_PRESETS)) {
    const resolved = resolveAgentPreset(name)
    const found = probe(resolved.command)
    const bundled = resolved.command === preset.command ? '' : '（桌面版自带）'
    process.stdout.write(`子 agent 命令 ${name}：${found ? `可用 ${found}${bundled}` : '没找到'}\n`)
  }
  const custom = typeof process.env.TEAMLEAD_AGENT_COMMAND === 'string'
    ? process.env.TEAMLEAD_AGENT_COMMAND.trim()
    : ''
  if (custom) process.stdout.write(`自定义子 agent 命令：${custom}\n`)
  const chosen = options.backend
    ? resolveAgentPreset(options.backend)
    : resolveAgentPreset(null, process.env)
  process.stdout.write(`默认使用：${chosen.name === 'custom' ? '自定义命令' : chosen.name}\n`)
  return 0
}

/** Ask the command for its version; that is the cheapest proof it can start. */
function probe(command) {
  const useShell = process.platform === 'win32'
  try {
    // A bundled CLI sits under a path with spaces, which cmd.exe needs quoted.
    const launcher = useShell && /\s/u.test(command) ? `"${command}"` : command
    const result = spawnSync(useShell ? `${launcher} --version` : command, useShell ? [] : ['--version'], {
      shell: useShell,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
    })
    if (result.error || result.status !== 0) return null
    const line = `${result.stdout ?? ''}`.trim().split(/\r?\n/)[0]
    return line || command
  } catch {
    return null
  }
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (invokedDirectly) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code
  }).catch(error => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}\n`)
      process.exitCode = 2
      return
    }
    process.stderr.write(`${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
