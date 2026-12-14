#!/usr/bin/env node
/**
 * `teamlead` — run a goal through several child agents without a host.
 *
 * Same engine the DSH plugin uses; the difference is where the children come
 * from. Here a CLI you already have (`claude`, `codex`) is the worker backend,
 * and run state lives under `~/.teamlead/state` unless you point it elsewhere.
 */
import { spawnSync } from 'node:child_process'
import { access, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_PRESETS, parseEnvAssignments, resolveAgentPreset } from '../lib/agent-cli.js'
import { DEFAULT_EXECUTION_PROFILES, EXECUTOR_SPECIALTY_LABELS } from '../lib/agent-profiles.js'
import { REPLAY_GOALS, createReplayAgent, prepareReplayWorkspace } from '../lib/demo-replay.js'
import { sendImReport, summarizeRun } from '../lib/im-notify.js'
import { resolveConfig } from '../lib/index.js'
import { buildReport } from '../lib/report.js'
import { createTemplateStore, expandTemplate, formatTemplateDetail, formatTemplateList } from '../lib/templates.js'
import { TERMINAL_STATUSES } from '../lib/store.js'
import { hasCustomAgentCommand, preflightWorker } from '../lib/worker-preflight.js'
// Kept as bin exports for the existing entry-point tests and scripters.
export { classifyWorkerFailure, preflightWorker } from '../lib/worker-preflight.js'
import { createStandaloneRuntime, resolveStandaloneStateDir } from '../lib/standalone.js'
import { runSetup, SETUP_USAGE } from '../lib/setup.js'
import { readVersion, runMcp } from './teamlead-mcp.js'

const USAGE = `用法：teamlead <命令> [参数]

  teamlead run "<目标>"        拆解目标、并行执行，最后打印合并报告
  teamlead demo               跑一个只读示例；没有装任何 agent CLI 时自动回放
  teamlead status <runId>      查看一次运行；加 --wait <秒> 等到结束
  teamlead sessions           总控视图：所有运行的状态、进度和下一步命令
  teamlead list                列出最近的运行
  teamlead report <runId>      只打印合并报告；加 --html <文件> 另存一页 HTML
  teamlead cancel <runId>      取消还在跑的运行
  teamlead resume <runId>      接着跑一次被中断的运行
  teamlead answer <runId> <答复>  回答运行提出的问题，让它继续
  teamlead flow [list]         列出可复用的流程模板
  teamlead flow show <id>      看一个流程模板的骨架和参数
  teamlead roles               列出内置角色编队
  teamlead mcp                 作为 MCP 服务运行，供 Claude Code / Cursor 调用
  teamlead setup --host codex  注册 MCP 并写入自动调度规则（也支持 claude / all）
  teamlead doctor              检查当前用的是哪个 agent 命令、状态存在哪
  teamlead --version, -v       打印 teamlead 版本

run 的选项：
  --backend <名字>    子 agent 用哪个已安装的命令（claude / codex / opencode，默认 claude）
  --agent-command <命令>  自定义子 agent 命令：从 stdin 读 prompt，把答案写到 stdout；
                      命令里写 {prompt_file} 时改成读 teamlead 写好的临时文件
  --agent-env K=V     给子 agent 多带一个环境变量（可重复，K=V 写在一起）
  --flow <id>         用流程模板起这次运行（模板的参数用 --set 传）
  --set name=value    流程模板的一个参数值（可重复）
  --reviewer          每个子任务完成后，再用独立子进程复核它的交付
  --im <webhook>      跑完后把结果推到飞书群机器人 webhook
  --cwd <目录>        这次运行的工作目录（默认当前目录）
  --state-dir <目录>  运行状态存哪（默认 ~/.teamlead/state）
  --model <名字>      记录在用量里，不传给命令本身
  --max-subtasks <n>  最多拆几个子任务
  --planner-timeout <秒> 单次规划总上限（默认 180，0 表示不限）
  --planner-idle-timeout <秒> 规划无输出多久后重试（默认 90，0 表示关闭）
  --wait <秒>         等待上限（默认 3600）
  --no-preflight      跳过启动前的子 agent 连通性检查
  --json              输出运行记录本身，方便脚本处理

demo 的选项：
  --replay            强制回放：不调用任何模型，播放一次录制好的运行
  --reviewer          打开独立复核（回放模式默认打开）

说明：子 agent 的输出会写进状态目录；报告正文在运行记录里，也能用 report 单独取。
标了 quick 的子任务完成后会先打印早期答复，合并报告在结束时打印。

${SETUP_USAGE}`

const DEFAULT_WAIT_SECONDS = 3600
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
    plannerTimeoutSeconds: null,
    plannerIdleTimeoutSeconds: null,
    waitSeconds: DEFAULT_WAIT_SECONDS,
    preflight: true,
    json: false,
    help: false,
    version: false,
    replay: false,
    reviewer: false,
    flow: null,
    sets: [],
    im: null,
    html: null,
    attention: null,
    answerText: '',
    flowAction: null,
    flowId: null,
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
    if (arg === '--replay') {
      options.replay = true
      continue
    }
    if (arg === '--reviewer') {
      options.reviewer = true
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
    if (arg === '--flow') {
      options.flow = valueOf(rest, 0, '--flow')
      rest.shift()
      continue
    }
    if (arg === '--set') {
      options.sets.push(valueOf(rest, 0, '--set'))
      rest.shift()
      continue
    }
    if (arg === '--im') {
      options.im = valueOf(rest, 0, '--im')
      rest.shift()
      continue
    }
    if (arg === '--html') {
      options.html = valueOf(rest, 0, '--html')
      rest.shift()
      continue
    }
    if (arg === '--attention') {
      options.attention = valueOf(rest, 0, '--attention')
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
    if (options.command === 'answer') {
      // `answer <runId> <答复>`: the decision is the second positional, so a
      // command that wanted no text cannot quietly swallow it as a run id.
      if (!options.runId) {
        options.runId = arg
        continue
      }
      if (!options.answerText) {
        options.answerText = arg
        continue
      }
      throw new UsageError(`多出来的参数：${arg}`)
    }
    if (options.command === 'flow') {
      if (!options.flowAction) {
        options.flowAction = arg
        continue
      }
      if (!options.flowId) {
        options.flowId = arg
        continue
      }
      throw new UsageError(`多出来的参数：${arg}`)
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
 * Turn repeated `--set name=value` flags into template parameters.
 *
 * A duplicate name is refused instead of letting the last one win, for the same
 * reason `--agent-env` does: a value silently replacing another is invisible in
 * the output and produces a goal about the wrong thing.
 */
function parseSets(assignments = []) {
  const values = {}
  const seen = new Set()
  for (const assignment of assignments) {
    const text = String(assignment ?? '')
    const index = text.indexOf('=')
    if (index <= 0) throw new UsageError(`--set 需要 name=value 形式，收到 "${text}"`)
    const name = text.slice(0, index).trim()
    const value = text.slice(index + 1)
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new UsageError(`--set 的参数名不合法：${name}`)
    if (seen.has(name)) throw new UsageError(`--set 重复给了参数 ${name}`)
    seen.add(name)
    values[name] = value
  }
  return values
}

/** Expand a workflow template into the goal a run starts with. */
async function expandFlow(flowId, sets, stateDir) {
  const store = createTemplateStore(stateDir, { warn: message => process.stderr.write(`[teamlead] ${message}\n`) })
  const template = await store.get(flowId)
  if (!template) {
    const available = (await store.list()).templates.map(item => item.id)
    throw new UsageError(`没有流程模板 ${flowId}；可用：${available.join(', ') || '（无）'}`)
  }
  try {
    return expandTemplate(template, sets)
  } catch (error) {
    const missing = Array.isArray(error?.parameters) ? error.parameters : []
    const hint = missing.length > 0 ? `（缺 ${missing.map(name => `--set ${name}=…`).join(' ')}）` : ''
    throw new UsageError(`流程模板 ${flowId} 展开失败：${error.message}${hint}`)
  }
}

/** Print the built-in role roster: the same catalogue the host console shows. */
function printRoles() {
  const lines = ['内置角色编队：']
  for (const profile of DEFAULT_EXECUTION_PROFILES) {
    const specialty = EXECUTOR_SPECIALTY_LABELS[profile.specialty] ?? profile.specialty
    lines.push(`- ${profile.name}（${profile.role} / ${specialty}）：${profile.description}`)
  }
  lines.push(
    '',
    '角色是宿主控制台里指派给子任务的身份，各自带一套工具与权限；',
    'CLI 里对应的是 `--reviewer`：每个子任务完成后，用独立的子进程复核交付。',
  )
  process.stdout.write(`${lines.join('\n')}\n`)
}

/** Print the template library, or one template's skeleton. */
async function printFlows(action, flowId, stateDir) {
  const store = createTemplateStore(stateDir, { warn: message => process.stderr.write(`[teamlead] ${message}\n`) })
  if (action === 'show') {
    if (!flowId) throw new UsageError('flow show 需要模板 id')
    const template = await store.get(flowId)
    if (!template) throw new UsageError(`没有流程模板 ${flowId}`)
    process.stdout.write(`${formatTemplateDetail(template)}\n`)
    return
  }
  if (action !== 'list') throw new UsageError(`未知的 flow 动作 ${action}；用 list 或 show`)
  process.stdout.write(`${formatTemplateList(await store.list())}\n`)
}

/** The next command a person can run for one session, or a dash. */
function nextStepOf(run, { openAttention, openQuestions, firstAttentionId = null }) {
  if (openAttention > 0) {
    const which = firstAttentionId ? ` --attention ${firstAttentionId}` : ''
    return `teamlead answer ${run.id} "<答复>"${which}`
  }
  if (run.status === 'interrupted') return `teamlead resume ${run.id}`
  if (openQuestions > 0) return `teamlead status ${run.id}   # 规划在等补充信息`
  if (['queued', 'planning', 'running', 'aggregating'].includes(run.status)) {
    return `teamlead status ${run.id} --wait 600`
  }
  return '—'
}

/** One derived row per run, shared by the text table and `--json`. */
function sessionRows(runs, now = Date.now()) {
  return runs.map(run => {
    const subtasks = Array.isArray(run.subtasks) ? run.subtasks : []
    const done = subtasks.filter(item => item.status === 'completed' || item.status === 'verified').length
    const open = (Array.isArray(run.attention?.items) ? run.attention.items : [])
      .filter((item, index) => item && !item.answer
        && !(item.source === 'planner' && subtasks.length > 0))
      .map((item, index) => item.id ?? `q${index + 1}`)
    const openQuestions = (Array.isArray(run.plan?.needsInput) ? run.plan.needsInput : [])
      .filter(item => item && !item.resolvedAt && !item.dismissedAt).length
    const at = Date.parse(run.updatedAt ?? run.finishedAt ?? run.startedAt ?? run.createdAt ?? '')
    return {
      id: run.id,
      status: run.status,
      goal: String(run.goal ?? '').replace(/\s+/g, ' ').trim(),
      done,
      total: subtasks.length,
      openAttention: open.length,
      openQuestions,
      firstAttentionId: open[0] ?? null,
      cwd: run.cwd ?? run.workspace?.base ?? null,
      ageSeconds: Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null,
      next: nextStepOf(run, { openAttention: open.length, openQuestions, firstAttentionId: open[0] ?? null }),
    }
  })
}

function ageOf(seconds) {
  if (seconds === null) return '-'
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  return `${Math.floor(seconds / 86400)}d`
}

/**
 * The session control view: what is running, what is waiting on you, what can be
 * resumed, and the next command for each one.
 *
 * This is the terminal counterpart of the host board. The board can start and
 * answer runs because it sits inside a session that can; the terminal entry
 * points at the same run files and hands back the command to run, instead of
 * pretending to switch a conversation it does not own.
 */
function printSessions(rows, stateDir, { json = false } = {}) {
  if (json) {
    process.stdout.write(`${JSON.stringify({ stateDir, sessions: rows }, null, 2)}\n`)
    return
  }
  if (rows.length === 0) {
    process.stdout.write(`还没有运行记录（状态目录 ${stateDir}）。\n`)
    return
  }
  const waiting = rows.filter(row => row.openAttention > 0 || row.status === 'interrupted' || row.openQuestions > 0)
  const active = rows.filter(row => ['queued', 'planning', 'running', 'aggregating'].includes(row.status)
    && !waiting.includes(row))
  const finished = rows.filter(row => !waiting.includes(row) && !active.includes(row))
  const line = row => {
    const progress = row.total > 0 ? `${row.done}/${row.total}` : '-'
    const goal = row.goal.length > 34 ? `${row.goal.slice(0, 33)}…` : row.goal
    return `  ${row.status.padEnd(12)} ${progress.padEnd(6)} ${ageOf(row.ageSeconds).padEnd(5)} `
      + `${row.id.padEnd(22)} ${goal}`
  }
  const section = (title, list) => {
    if (list.length === 0) return
    process.stdout.write(`\n${title}（${list.length}）\n`)
    for (const row of list) {
      process.stdout.write(`${line(row)}\n`)
      if (row.next !== '—') process.stdout.write(`      → ${row.next}\n`)
    }
  }
  process.stdout.write(`状态目录 ${stateDir} · ${rows.length} 条运行\n`)
  section('等你处理', waiting)
  section('正在跑', active)
  section('已结束', finished)
  process.stdout.write('\n看板：宿主里打开 Board 看实时卡片；终端里用 `teamlead sessions` 看同一批 run。\n')
}

/** Write one run as a self-contained HTML page. */
async function writeHtmlReport(record, target, log) {
  const file = path.resolve(target)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, buildReport([record], { title: `teamlead run ${record.id}` }), 'utf8')
  log(`HTML 报告：${file}`)
  return file
}

/** Push the finished run to an IM bot, without letting a delivery failure fail the run. */
async function pushIm(options, run, report) {
  if (!options.im) return
  const artifacts = (Array.isArray(run?.subtasks) ? run.subtasks : [])
    .flatMap(subtask => (Array.isArray(subtask.deliverables) ? subtask.deliverables : []))
    .filter(item => item?.status === 'verified' && item.path)
    .map(item => item.path)
  const text = summarizeRun(run, { report, artifacts })
  const result = await sendImReport({ webhook: options.im, text })
  if (result.ok) process.stderr.write('[teamlead] 已推送到 IM\n')
  else process.stderr.write(`[teamlead] IM 推送未成功：${result.error}（运行结果不受影响）\n`)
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
  const commands = new Set([
    'run', 'demo', 'status', 'resume', 'list', 'sessions', 'report', 'cancel', 'answer', 'flow', 'roles',
  ])
  if (!commands.has(options.command)) throw new UsageError(`未知命令 ${options.command}`)
  if (options.command === 'demo' && options.goal !== DEMO_GOALS.zh && options.goal !== DEMO_GOALS.en) {
    throw new UsageError('demo 不接受目标参数；直接运行 teamlead demo')
  }
  const stateDir = resolveStandaloneStateDir(options.stateDir)
  const log = message => process.stderr.write(`[teamlead] ${message}\n`)

  // The library views read files and the state directory only, so they never
  // touch a backend or create a run.
  if (options.command === 'roles') {
    printRoles()
    return 0
  }
  if (options.command === 'flow') {
    await printFlows(options.flowAction ?? 'list', options.flowId, stateDir)
    return 0
  }

  if (options.replay && options.command !== 'demo') {
    throw new UsageError('--replay 只用于 demo：它播放一次录制好的演示，不调用模型')
  }
  if (options.command === 'run' && !options.goal.trim() && !options.flow) {
    throw new UsageError('run 需要目标，例如：teamlead run "把 README 翻译成英文"')
  }
  if (['status', 'resume', 'report', 'cancel'].includes(options.command) && !options.runId) {
    throw new UsageError(`${options.command} 需要 runId`)
  }
  if (options.command === 'answer') {
    if (!options.runId) throw new UsageError('answer 需要 runId 和答复')
    if (!options.answerText.trim()) {
      throw new UsageError('answer 需要答复内容，例如：teamlead answer <runId> "用方案 A"')
    }
  }
  if (options.im && !['run', 'demo', 'report'].includes(options.command)) {
    throw new UsageError('--im 只用于 run / demo / report')
  }
  if (options.html && !['run', 'demo', 'report'].includes(options.command)) {
    throw new UsageError('--html 只用于 run / demo / report')
  }

  let agentEnv = {}
  try {
    agentEnv = parseEnvAssignments(options.agentEnv)
  } catch (error) {
    throw new UsageError(error.message)
  }
  let sets = {}
  try {
    sets = parseSets(options.sets)
  } catch (error) {
    throw new UsageError(error.message)
  }
  if (Object.keys(sets).length > 0 && !options.flow) {
    throw new UsageError('--set 是 --flow 的参数，单独使用没有效果')
  }

  const env = { ...process.env, ...agentEnv }

  let goal = options.goal
  if (options.command === 'run' && options.flow) {
    const expanded = await expandFlow(options.flow, sets, stateDir)
    goal = expanded.goal
    log(`流程 ${expanded.templateId}（${expanded.title}）展开成 ${expanded.goal.length} 字的目标`)
  }

  // `demo` has to work on a machine with no agent CLI installed; that is what it
  // is for. A failed preflight falls back to the recorded replay instead of
  // exiting, and says so before printing anything that could look live.
  let replay = options.command === 'demo' && options.replay === true
  const needsBackend = ['run', 'demo', 'resume'].includes(options.command) && !replay
  // A custom command is written by hand and its failure text is unreadable, so
  // it is probed only by the run itself; a named backend is what has a login to
  // check and a gateway that can be closed.
  if (needsBackend && options.preflight && !hasCustomAgentCommand({
    backend: options.backend,
    agentCommand: options.agentCommand,
    env,
  })) {
    const verdict = await preflightWorker({
      backend: options.backend,
      env,
      cwd: path.resolve(options.cwd ?? process.cwd()),
      log,
    })
    if (verdict.ok === false) {
      if (options.command === 'demo') {
        replay = true
        log(`子 agent 预检失败（${verdict.reason}），改用回放模式。`)
        process.stderr.write('[teamlead] 回放不调用模型、不联网，播放一次录制好的运行；装好 claude / codex 后重跑就是真实运行。\n')
      } else {
        process.stderr.write(`[teamlead] 子 agent 预检失败：${verdict.reason}\n`)
        process.stderr.write(`[teamlead] ${verdict.hint}\n`)
        process.stderr.write('[teamlead] 修好后重试；不想检查就加 --no-preflight。\n')
        return 1
      }
    }
    if (verdict.ok === null && !replay) {
      process.stderr.write(`[teamlead] 预检没有得到明确结果（${verdict.diagnostic}），继续尝试。\n`)
    }
  }

  const lang = demoLanguage(process.env)
  let runCwd = options.cwd ? path.resolve(options.cwd) : process.cwd()
  let replayAgent = null
  if (replay) {
    // A demo must not write into the checkout it is describing, so the replay
    // gets a scratch workspace under the state directory unless --cwd says
    // otherwise.
    runCwd = options.cwd ? path.resolve(options.cwd) : await prepareReplayWorkspace(stateDir)
    goal = REPLAY_GOALS[lang] ?? REPLAY_GOALS.zh
    replayAgent = createReplayAgent({ cwd: runCwd, lang, log })
    log(`演示目录：${runCwd}`)
  }
  const reviewer = replay || options.reviewer === true

  const runtime = await createStandaloneRuntime({
    config: resolveConfig({
      ...(options.maxSubtasks ? { maxSubtasks: options.maxSubtasks } : {}),
      ...(options.plannerTimeoutSeconds !== null
        ? { plannerTimeoutSeconds: options.plannerTimeoutSeconds }
        : {}),
      ...(options.plannerIdleTimeoutSeconds !== null
        ? { plannerIdleTimeoutSeconds: options.plannerIdleTimeoutSeconds }
        : {}),
      // The CLI has no host presets, so its reviewer is a fresh child of the same
      // backend. That is opt-in (`--reviewer`) instead of a host-style
      // restriction, and the run record keeps the reviewer's own evidence.
      ...(reviewer ? { reviewerEnabled: true, reviewerAllowSameBackend: true } : {}),
    }),
    stateDir: options.stateDir ?? undefined,
    cwd: runCwd,
    backend: options.backend ?? undefined,
    commandLine: options.agentCommand ?? undefined,
    model: options.model ?? undefined,
    env,
    log,
    ...(replayAgent ? { agent: replayAgent } : {}),
  }).init()

  if (options.command === 'run' || options.command === 'demo') {
    const started = await runtime.start(goal, {
      ...(options.maxSubtasks ? { overrides: { maxSubtasks: options.maxSubtasks } } : {}),
      ...(replay ? { origin: { kind: 'replay' } } : {}),
    })
    process.stderr.write(`[teamlead] 已开始 ${started.id}\n`)
    // JSON output is parsed by scripts, so the early answers must not join it.
    const run = options.json || options.waitSeconds <= 0
      ? await waitForTerminal(runtime, started.id, options.waitSeconds)
      : await waitForTerminalStreaming(runtime, started.id, options.waitSeconds)
    const code = await printRun(runtime, run, options)
    const record = (options.html || options.im) ? await runtime.store.read(run.id) : null
    if (record && options.html) await writeHtmlReport(record, options.html, log)
    if (record) await pushIm(options, record, await runtime.report(run.id))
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

  if (options.command === 'answer') {
    let result
    try {
      result = await runtime.answer(options.runId, options.attention ?? undefined, options.answerText)
    } catch (error) {
      // "this run has three open questions" and "that one was already answered"
      // are answers to a mistyped command, not crashes; they get the usage path.
      throw new UsageError(error?.message ?? String(error))
    }
    process.stderr.write(`[teamlead] 已回答 ${result.attentionId}（${result.run.id}）\n`)
    if (result.reason) log(result.reason)
    const run = result.resumed
      ? await waitForTerminal(runtime, options.runId, options.waitSeconds)
      : result.run
    return printRun(runtime, run, options)
  }

  if (options.command === 'sessions') {
    printSessions(sessionRows(await runtime.list()), stateDir, { json: options.json })
    return 0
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
    const record = (options.html || options.im) ? await runtime.store.read(options.runId) : null
    if (record && options.html) await writeHtmlReport(record, options.html, log)
    if (record) await pushIm(options, record, text)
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
