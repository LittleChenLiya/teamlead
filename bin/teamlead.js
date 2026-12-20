#!/usr/bin/env node
/**
 * `teamlead` — run a goal through several child agents without a host.
 *
 * Same engine the DSH plugin uses; the difference is where the children come
 * from. Here a CLI you already have (`claude`, `codex`) is the worker backend,
 * and run state lives under `~/.teamlead/state` unless you point it elsewhere.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { access, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_PRESETS, parseEnvAssignments, resolveAgentPreset } from '../lib/agent-cli.js'
import { classifyError, corruptStateError, errorText, unknownRunError } from '../lib/errors.js'
import { handoffLines } from '../lib/handoff.js'
import { resolveConfig } from '../lib/index.js'
import { failureKindLine, hasUnappliedAnswer } from '../lib/orchestrator.js'
import { createStore, TERMINAL_STATUSES } from '../lib/store.js'
import { hasCustomAgentCommand, preflightWorker } from '../lib/worker-preflight.js'
// Kept as bin exports for the existing entry-point tests and scripters.
export { classifyWorkerFailure, preflightWorker } from '../lib/worker-preflight.js'
import { createStandaloneRuntime, resolveStandaloneStateDir, selectWorker } from '../lib/standalone.js'
import { describeWorkspace } from '../lib/workspace.js'
import { runSetup, SETUP_USAGE } from '../lib/setup.js'
import { readVersion, runMcp } from './teamlead-mcp.js'

const USAGE = `用法：teamlead <命令> [参数]

  teamlead run "<目标>"        拆解目标、并行执行，最后打印合并报告
  teamlead demo               跑一个不改文件的只读示例（使用当前 agent 登录）
  teamlead status <runId>      查看一次运行；加 --wait <秒> 等到结束
                               终态 run 的退出码：completed 0、cancelled 130、其他终态 1
  teamlead list                列出最近的运行
  teamlead report <runId>      只打印合并报告
  teamlead cancel <runId>      取消还在跑的运行
  teamlead resume <runId>      接着跑一次被中断的运行
  teamlead mcp                 作为 MCP 服务运行，供 Claude Code / Cursor 调用
  teamlead setup --host codex  注册 MCP 并写入自动调度规则（也支持 claude / all）
  teamlead doctor              检查当前用的是哪个 agent 命令、状态存在哪
  teamlead --version, -v       打印 teamlead 版本

run 的选项：
  --backend <名字>    子 agent 用哪个已安装的命令（claude / codex / opencode，默认 claude）
  --agent-command <命令>  自定义子 agent 命令：从 stdin 读 prompt，把答案写到 stdout；
                      命令里写 {prompt_file} 时改成读 teamlead 写好的临时文件
  --agent-env K=V     给子 agent 多带一个环境变量（可重复，K=V 写在一起）
  --cwd <目录>        这次运行的工作目录（默认当前目录）
  --state-dir <目录>  运行状态存哪（默认 ~/.teamlead/state）
  --model <名字>      记录在用量里，不传给命令本身
  --max-subtasks <n>  最多拆几个子任务
  --max-calls <次数>  整个 run 的子进程调用上限（非负整数，0 表示不限，默认 80）
  --max-tokens <个数> 整个 run 的 token 上限（非负整数，0 表示不限，默认不限）
  --deadline <分钟>   单次执行窗口，1 到 720 之间的整数分钟（默认 120）
  --planner-timeout <秒> 单次规划总上限（默认 180，0 表示不限）
  --planner-idle-timeout <秒> 规划无输出多久后重试（默认 90，0 表示关闭）
  --wait <秒>         等待上限（run / resume 默认 3600；status 默认 0，只看一次）
  --no-preflight      跳过启动前的子 agent 连通性检查
  --json              输出运行记录本身，方便脚本处理

说明：子 agent 的输出会写进状态目录；报告正文在运行记录里，也能用 report 单独取。
标了 quick 的子任务完成后会先打印早期答复，合并报告在结束时打印。

花费与时长硬闸：--max-calls 与 --max-tokens 不是同一个东西，各自独立生效。
  · 调用数统计整个 run 的子进程调用，包含规划尝试和修复重试；--max-calls 2 很可能是
    「规划 + 1 个子任务」，不是两个子任务。
  · token 上限依赖子 agent 上报 usage；自定义命令通常不上报，token 闸不会生效，
    调用次数与时长仍然有效。
  · deadline 是单次执行窗口，不是整个 run 的总时长；排队结束和每次 resume 会重新计时。
  · 调用次数与 token 上限在 resume 时只能收紧不能放宽；被上限停下的 run 不能靠 resume
    加预算，只能新开 run。

${SETUP_USAGE}`

const DEFAULT_WAIT_SECONDS = 3600
/**
 * `status` reads one snapshot unless `--wait` asks for more, which is what the
 * usage text and the MCP surface already promise. Waiting by default made a
 * plain `status <id>` block for up to an hour.
 */
const DEFAULT_STATUS_WAIT_SECONDS = 0
/** Read-only first-run goals; keep the Chinese one aligned with the console example. */
const DEMO_GOALS = Object.freeze({
  zh: [
    '先跑一遍看看：读这个仓库，同时做三件事，结论直接写在回答里，不要改任何文件。',
    '1) 列出主要模块和入口，各自负责什么；',
    '2) 说清发布流程：版本号在哪改、怎么打包、怎么发；',
    '3) 给出跑测试的命令，并指出新环境最容易踩的两个坑。',
    '最后合成一页上手说明，三部分各留一句结论。',
  ].join('\n'),
  en: [
    'First-run evaluation: read this repository and investigate three areas. Put your conclusions in the answer and do not modify any files.',
    '1) List the main modules and entry points and explain what each one does.',
    '2) Explain the release process: where versions are changed, how the package is built and how it is published.',
    '3) Give the test commands and call out two pitfalls for a new environment.',
    'Finish with a one-page getting-started summary, with one conclusion for each area.',
  ].join('\n'),
})

function demoLanguage(env) {
  const explicit = env.TEAMLEAD_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || env.LANGUAGE
  if (explicit) return /^zh(?:[-_]|$)/i.test(explicit.trim()) ? 'zh' : 'en'
  try {
    return /^zh(?:-|$)/i.test(Intl.DateTimeFormat().resolvedOptions().locale) ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}
const STAR_URL = 'https://github.com/LittleChenLiya/teamlead'

function enabled(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim())
}

/**
 * Ask once, after a successful run, for a star.
 *
 * Only in an interactive terminal and only for non-JSON output, so scripts and
 * MCP callers never get the line. The marker lives in the state directory, so a
 * machine that already saw it stays quiet, including after `demo`.
 */
async function showStarTipOnce(env, options, code) {
  if (code !== 0 || options.json) return
  if (enabled(env.TEAMLEAD_NO_TIPS)) return
  if (!enabled(env.TEAMLEAD_TIPS) && process.stdout.isTTY !== true) return
  const dir = resolveStandaloneStateDir(options.stateDir)
  const marker = path.join(dir, 'star-tip-shown')
  try {
    await access(marker)
    return
  } catch {
    // Not shown yet on this machine.
  }
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(marker, `${new Date().toISOString()}\n`)
  } catch {
    return
  }
  process.stdout.write(demoLanguage(env) === 'zh'
    ? `\n如果这个 run 省了你的时间，给 teamlead 一个 star：${STAR_URL}\n（只提示这一次；TEAMLEAD_NO_TIPS=1 可关闭）\n`
    : `\nIf this run saved you time, a star helps: ${STAR_URL}\n(Shown once; set TEAMLEAD_NO_TIPS=1 to disable)\n`)
}

/** How often the CLI looks for a finished quick subtask while it waits. */
const EARLY_POLL_SECONDS = 5

function valueOf(argv, index, flag) {
  const value = argv[index]
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`${flag} 需要一个值`)
  }
  return value
}

class UsageError extends Error {}

/** The id inside an "unknown run" error, when the message carries one. */
function unknownRunIdOf(error) {
  if (error?.runId) return String(error.runId)
  const match = /^unknown run ([^;\s]+)/iu.exec(String(error?.message ?? error ?? ''))
  return match ? match[1] : ''
}

/**
 * Whether an error means "this id has no run".
 *
 * The code is authoritative when present, including when it is a *different*
 * known code (a corrupt record also carries `runId`, and is not a missing run).
 * The anchored pattern is only a fallback for errors that predate the code, and
 * `^unknown run\b` deliberately does not match prose such as "unknown runner".
 */
export function isUnknownRun(error) {
  if (error?.code === 'unknown-run') return true
  if (error?.code) return false
  if (error?.runId) return true
  return /^unknown run\b/iu.test(String(error?.message ?? error ?? ''))
}

/**
 * One sentence a person can act on. The MCP hint says `superagent_list`, which
 * is not a command this binary has, so the CLI names its own listing verb.
 */
function unknownRunLine(error) {
  const runId = unknownRunIdOf(error)
  return `没有找到运行 ${runId}。用 teamlead list 看有哪些运行记录；`
    + '如果这次 run 是在别的状态目录启动的，用 --state-dir 指过去。'
}

/**
 * A second process resuming a run the first one still owns.
 *
 * The orchestrator's message names `superagent_cancel`, a DSH tool this binary
 * does not have, and the raw error arrives with a stack. Both are replaced with
 * the CLI verbs that exist here.
 */
function runOwnedLine(error) {
  const detail = String(error?.message ?? error ?? '')
  const runId = error?.runId
    ?? (/\brun ([0-9A-Za-z][0-9A-Za-z-]{0,63})\b/u.exec(detail) ?? [])[1]
    ?? '<runId>'
  return `运行 ${runId} 还在别的进程里跑，这里接着跑会把同样的子任务跑两遍。`
    + `先用 teamlead status ${runId} --wait 600 看进度；要停下就 teamlead cancel ${runId}；`
    + `等它结束后再 teamlead resume ${runId}。`
}

/**
/**
 * A state file that exists but cannot be parsed is not a missing run: the store
 * already moved it aside, and the user needs the path to look at.
 */
function corruptRunLine(error) {
  const path = error?.quarantinedPath
  return `运行 ${error?.runId ?? ''} 的状态文件不是合法 JSON，无法读取`
    + `${path ? `；原文件已保留在 ${path}` : ''}。检查后删除这个文件，其它运行不受影响。`
}

/** A non-negative whole number, where `0` means "no limit". */
function wholeNumber(raw, flag) {
  const text = String(raw).trim()
  if (!/^\d+$/u.test(text)) throw new UsageError(`${flag} 需要非负整数，0 表示不限`)
  return Number(text)
}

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
    maxModelCalls: null,
    maxTokens: null,
    deadlineMinutes: null,
    plannerTimeoutSeconds: null,
    plannerIdleTimeoutSeconds: null,
    waitSeconds: null,
    preflight: true,
    json: false,
    help: false,
    version: false,
  }
  const rest = [...argv]
  while (rest.length > 0) {
    const arg = rest.shift()
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    if (arg === '--version' || arg === '-v') {
      options.version = true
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
    if (arg === '--max-calls') {
      const raw = valueOf(rest, 0, '--max-calls')
      rest.shift()
      options.maxModelCalls = wholeNumber(raw, '--max-calls')
      continue
    }
    if (arg === '--max-tokens') {
      const raw = valueOf(rest, 0, '--max-tokens')
      rest.shift()
      options.maxTokens = wholeNumber(raw, '--max-tokens')
      continue
    }
    if (arg === '--deadline') {
      const raw = valueOf(rest, 0, '--deadline')
      rest.shift()
      // `0` is not "no limit" here: resolveConfig clamps minutes to at least 1,
      // so accepting it would silently run a 1-minute deadline instead.
      const text = String(raw).trim()
      const number = Number(text)
      if (!/^\d+$/u.test(text) || number < 1 || number > 720) {
        throw new UsageError('--deadline 需要 1 到 720 之间的整数分钟（0 不是「不限」）')
      }
      options.deadlineMinutes = number
      continue
    }
    if (arg === '--planner-timeout') {
      const raw = valueOf(rest, 0, '--planner-timeout')
      rest.shift()
      const number = Number(raw)
      if (!Number.isFinite(number) || number < 0 || number > 3600) {
        throw new UsageError('--planner-timeout 需要 0 到 3600 之间的秒数')
      }
      options.plannerTimeoutSeconds = number
      continue
    }
    if (arg === '--planner-idle-timeout') {
      const raw = valueOf(rest, 0, '--planner-idle-timeout')
      rest.shift()
      const number = Number(raw)
      if (!Number.isFinite(number) || number < 0 || number > 3600) {
        throw new UsageError('--planner-idle-timeout 需要 0 到 3600 之间的秒数')
      }
      options.plannerIdleTimeoutSeconds = number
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
    if (options.command === 'demo') {
      throw new UsageError('demo 不接受目标参数；直接运行 teamlead demo')
    }
    if (!options.runId) {
      options.runId = arg
      continue
    }
    throw new UsageError(`多出来的参数：${arg}`)
  }
  if (options.command === 'demo') options.goal = DEMO_GOALS[demoLanguage(process.env)]
  // The default belongs to the command, not the flag: `run` and `resume` wait
  // for the merged report, while `status` is a one-shot read unless `--wait`
  // asks otherwise. `--wait 0` still means "do not wait" for every command.
  if (options.waitSeconds === null) {
    options.waitSeconds = options.command === 'status' ? DEFAULT_STATUS_WAIT_SECONDS : DEFAULT_WAIT_SECONDS
  }
  return options
}

function statusLine(run, { includeError = true } = {}) {
  const parts = [run.id, run.status]
  const subtasks = Array.isArray(run.subtasks) ? run.subtasks : []
  if (subtasks.length > 0) {
    const done = subtasks.filter(item => item.status === 'completed' || item.status === 'verified').length
    parts.push(`${done}/${subtasks.length} 子任务完成`)
  }
  if (includeError && run.error) parts.push(errorText(run.error))
  return parts.join('  ')
}

function terminalExitCode(status) {
  if (status === 'completed') return 0
  if (status === 'cancelled') return 130
  return 1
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

/**
 * Read one run without creating state, so a resume can use its recorded backend.
 * A damaged file is reported by the store as "not valid JSON" and quarantined;
 * the path comes back with the result so the CLI can say what happened instead
 * of treating the run as missing.
 */
async function readRunRecord(options) {
  const store = createStore(resolveStandaloneStateDir(options.stateDir), { warn: () => {} })
  const record = await store.read(options.runId)
  return {
    record,
    quarantined: record ? null : (store.corrupt?.get?.(options.runId) ?? null),
  }
}

async function main(argv) {
  // The MCP server owns stdin and has its own flag set, so it never goes
  // through the parser that expects a goal or a run id.
  if (argv[0] === 'mcp') return runMcp(argv.slice(1))
  if (argv[0] === 'setup') {
    const code = await runSetup(argv.slice(1))
    await showStarTipOnce(process.env, { json: false }, code)
    return code
  }
  if (argv.length === 1 && argv[0] === 'version') {
    process.stdout.write(`${await readVersion()}\n`)
    return 0
  }
  const options = parseArgs(argv)
  if (options.version) {
    process.stdout.write(`${await readVersion()}\n`)
    return 0
  }
  if (options.help || !options.command) {
    process.stdout.write(`${USAGE}\n`)
    return options.command || options.help ? 0 : 2
  }
  if (options.command === 'doctor') {
    const code = await runDoctor(options)
    await showStarTipOnce(process.env, options, code)
    return code
  }
  const commands = new Set(['run', 'demo', 'status', 'resume', 'list', 'report', 'cancel'])
  if (!commands.has(options.command)) throw new UsageError(`未知命令 ${options.command}`)
  if (options.command === 'demo' && options.goal !== DEMO_GOALS.zh && options.goal !== DEMO_GOALS.en) {
    throw new UsageError('demo 不接受目标参数；直接运行 teamlead demo')
  }
  // Validate required arguments before spending a model call on preflight or
  // creating state for a command that cannot run.
  if (options.command === 'run' && !options.goal.trim()) {
    throw new UsageError('run 需要目标，例如：teamlead run "把 README 翻译成英文"')
  }
  if (['status', 'resume', 'report', 'cancel'].includes(options.command) && !options.runId) {
    throw new UsageError(`${options.command} 需要 runId`)
  }
  // Before any run record exists: a `--cwd` that is missing or is a file used
  // to be accepted, then the run failed during planning and the user was told
  // the plan was at fault. `resume` already refuses a vanished directory; both
  // commands that create a run now say the same thing about the same mistake.
  if (['run', 'demo'].includes(options.command) && options.cwd) {
    const runCwd = path.resolve(options.cwd)
    const directory = statSync(runCwd, { throwIfNoEntry: false })?.isDirectory() ?? false
    if (!directory) {
      const reason = existsSync(runCwd) ? `${runCwd} 不是目录` : `工作目录 ${runCwd} 不存在`
      throw new UsageError(`${reason}。用 teamlead ${options.command} --cwd <目录> 指定这次的工作目录。`)
    }
  }

  let agentEnv = {}
  try {
    agentEnv = parseEnvAssignments(options.agentEnv)
  } catch (error) {
    throw new UsageError(error.message)
  }

  const env = { ...process.env, ...agentEnv }
  // A resume has to use the backend the run was started with, and the preflight
  // below must probe that one instead of the default CLI. Reading the record
  // here is the same work the runtime does later; it costs one file read.
  const recordedState = options.command === 'resume' ? await readRunRecord(options) : null
  // A damaged file is moved aside by the store; saying "no such run" would
  // hide the one thing the user can act on.
  if (recordedState?.quarantined) throw corruptStateError(options.runId, recordedState.quarantined)
  if (options.command === 'resume' && !recordedState.record) throw unknownRunError(options.runId)
  const recorded = recordedState?.record ?? null
  // One merge rule for both the preflight and the actual resume, so the probe
  // can never disagree with which backend runs (including the cross-field rule
  // that an explicit --backend drops a recorded custom command).
  const resumeWorker = options.command === 'resume'
    ? selectWorker({
      explicit: {
        backend: options.backend,
        agentCommand: options.agentCommand,
        model: options.model,
        cwd: options.cwd ? path.resolve(options.cwd) : null,
      },
      saved: recorded?.worker ?? null,
      env,
      runId: options.runId,
      finished: recorded?.status === 'completed',
    })
    : null
  const backend = resumeWorker?.backend ?? options.backend ?? null
  const agentCommand = resumeWorker?.agentCommand ?? options.agentCommand ?? null
  const probeCwd = options.cwd ?? resumeWorker?.cwd ?? null
  // A custom command is written by hand and its failure text is unreadable, so
  // it is probed only by the run itself; a named backend is what has a login to
  // check and a gateway that can be closed.
  if ((options.command === 'run' || options.command === 'demo' || options.command === 'resume')
    && options.preflight && !hasCustomAgentCommand({
      backend,
      agentCommand,
      env,
    })) {
    const verdict = await preflightWorker({
      backend,
      env,
      cwd: path.resolve(probeCwd ?? process.cwd()),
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
    config: resolveConfig({
      ...(options.maxSubtasks ? { maxSubtasks: options.maxSubtasks } : {}),
      ...(options.maxModelCalls !== null ? { maxModelCallsPerRun: options.maxModelCalls } : {}),
      ...(options.maxTokens !== null ? { maxTokensPerRun: options.maxTokens } : {}),
      ...(options.deadlineMinutes !== null ? { deadlineMinutes: options.deadlineMinutes } : {}),
      ...(options.plannerTimeoutSeconds !== null
        ? { plannerTimeoutSeconds: options.plannerTimeoutSeconds }
        : {}),
      ...(options.plannerIdleTimeoutSeconds !== null
        ? { plannerIdleTimeoutSeconds: options.plannerIdleTimeoutSeconds }
        : {}),
    }),
    stateDir: options.stateDir ?? undefined,
    // Only an explicit --cwd overrides the directory recorded with the run;
    // passing the process directory would make a resume work in the wrong tree.
    cwd: options.cwd ?? undefined,
    backend: options.backend ?? undefined,
    commandLine: options.agentCommand ?? undefined,
    model: options.model ?? undefined,
    agentEnvKeys: Object.keys(agentEnv),
    env,
    log: message => process.stderr.write(`[teamlead] ${message}\n`),
  }).init()

  if (options.command === 'run' || options.command === 'demo') {
    const started = await runtime.start(options.goal, {
      ...(options.maxSubtasks ? { overrides: { maxSubtasks: options.maxSubtasks } } : {}),
    })
    process.stderr.write(`[teamlead] 已开始 ${started.id}\n`)
    // JSON output is parsed by scripts, so the early answers must not join it.
    const run = options.json || options.waitSeconds <= 0
      ? await waitForTerminal(runtime, started.id, options.waitSeconds)
      : await waitForTerminalStreaming(runtime, started.id, options.waitSeconds)
    const code = await printRun(runtime, run, options)
    await showStarTipOnce(env, options, code)
    return code
  }

  if (options.command === 'status') {
    const run = await runtime.status(options.runId, options.waitSeconds)
    return printRun(runtime, run, options)
  }

  if (options.command === 'resume') {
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
    const text = await runtime.report(options.runId)
    process.stdout.write(text ? `${text}\n` : '这次运行还没有报告。\n')
    return text ? 0 : 1
  }

  if (options.command === 'cancel') {
    const run = await runtime.cancel(options.runId)
    process.stdout.write(`${statusLine(run ?? { id: options.runId, status: 'cancelled' })}\n`)
    return 0
  }

  return 0
}

async function printRun(runtime, run, options) {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(run, null, 2)}\n`)
    return terminalExitCode(run.status)
  }
  // The error is printed once, as its own line: the summary line keeps to the
  // id, status and progress so a long failure reason does not repeat.
  process.stdout.write(`${statusLine(run, { includeError: false })}\n`)
  if (run.error) process.stdout.write(`原因：${errorText(run.error)}\n`)
  // 失败归因只由已存字段算出，没有新参数，也不改变退出码与 --json 结构。
  const attribution = failureKindLine(run)
  if (attribution) process.stdout.write(`${attribution}\n`)
  // A completed run can still be holding an answer whose reopen failed; without
  // this line the status reads as finished and the answer looks applied.
  if (run.status === 'completed' && hasUnappliedAnswer(run)) {
    process.stdout.write('有一个答复还没用上，下次 resume 会重新汇总（可能产生调用）。\n')
  }
  // Same section `superagent_status` prints, from the same function, so the
  // conflict files, both branches and the command that resolves them survive in
  // the CLI instead of collapsing into "check the workspace".
  for (const line of describeWorkspace(run.workspace)) process.stdout.write(`${line}\n`)
  // A terminal run has nothing left to wait for: --wait 0 must report the same
  // status code as --json instead of calling a finished failure "还在跑".
  if (terminalExitCode(run.status) !== 0
    && !TERMINAL_STATUSES.has(run.status)
    && options.waitSeconds <= 0) {
    process.stdout.write('还在跑。用 teamlead status <runId> --wait 600 继续等。\n')
    return 0
  }
  // 交接包只属于 `status`：`run` 与 `resume` 刚跑完就把报告打完，脚本也在解析
  // 它们的输出，两处保持原样。
  if (options.command === 'status') {
    for (const line of handoffLines(run)) process.stdout.write(`${line}\n`)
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
  process.stdout.write('运行记录会保存后端和 --agent-command，resume 时复用；不要把密钥写进命令，'
    + '含明显密钥形态（sk-、ghp_、github_pat_、AKIA、私钥头）的命令不会落盘，resume 时会要求重新提供。\n')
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

/**
 * Whether this file is the process entry point.
 *
 * npm links bins as symlinks on POSIX, so `process.argv[1]` is the link while
 * `import.meta.url` is already the real file. Comparing the resolved paths
 * without following the link made every `npx`/global invocation exit 0 and
 * print nothing.
 */
function isEntryPoint() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  }
}

const invokedDirectly = isEntryPoint()

if (invokedDirectly) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code
  }).catch(error => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}\n`)
      process.exitCode = 2
      return
    }
    // A mistyped run id is the most common CLI mistake; a stack trace and the
    // MCP tool name help nobody. One sentence names the real next step.
    if (isUnknownRun(error)) {
      process.stderr.write(`${unknownRunLine(error)}\n`)
      process.exitCode = 1
      return
    }
    // A damaged file is a different problem with a different next step.
    if (error?.code === 'corrupt-state' || classifyError(error).id === 'corrupt') {
      process.stderr.write(`${corruptRunLine(error)}\n`)
      process.exitCode = 1
      return
    }
    // Resuming a run another process still owns is not a crash: the CLI names
    // its own status/cancel verbs instead of the DSH tool names in the cause.
    if (classifyError(error).id === 'run-owned') {
      process.stderr.write(`${runOwnedLine(error)}\n`)
      process.exitCode = 1
      return
    }
    // Messages written for the person at the keyboard: a resume that needs the
    // command back, or a recorded working directory that no longer exists.
    if (error?.code === 'agent-command-required' || error?.code === 'run-cwd-missing') {
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
      return
    }
    process.stderr.write(`${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
