#!/usr/bin/env node
/**
 * `teamlead-mcp` — the standalone runtime as MCP tools, for Claude Code, Cursor
 * and anything else that speaks the protocol.
 *
 * stdout belongs to JSON-RPC, so every diagnostic goes to stderr. The working
 * directory the editor launches this command in becomes the run's workspace.
 */
import { realpathSync } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../lib/index.js'
import { serveStdio } from '../lib/mcp-server.js'
import { createStandaloneRuntime } from '../lib/standalone.js'
import { hasCustomAgentCommand } from '../lib/worker-preflight.js'

const USAGE = `用法：teamlead-mcp [选项]

把 teamlead 暴露成 MCP 工具（stdio）。编辑器里配置 command 为本命令即可。

  --backend <名字>    子 agent 用哪个已安装的命令（claude / codex，默认 claude）
  --agent-command <命令>  自定义子 agent 命令：从 stdin 读 prompt，把答案写到 stdout
  --cwd <目录>        运行目录（默认这个进程启动时所在的目录）
  --state-dir <目录>  运行状态存哪（默认 ~/.teamlead/state）
  --model <名字>      记录在用量里，不传给命令本身
  --max-subtasks <n>  最多拆几个子任务
  --planner-timeout <秒> 单次规划总上限（默认 180，0 表示不限）
  --planner-idle-timeout <秒> 规划无输出多久后重试（默认 90，0 表示关闭）
  --no-preflight      不在 teamlead_run / resume 前检查子 agent 连通性
  -h, --help          打印这段说明

Claude Code 的配置示例（~/.claude.json 或项目的 .mcp.json）：

  "mcpServers": {
    "teamlead": { "command": "npx", "args": ["-y", "@xiangyixie/teamlead", "mcp"] }
  }`

/** Parse the few flags this entry point takes; anything else is a mistake. */
export function parseMcpArgs(argv) {
  const options = {
    backend: null,
    agentCommand: null,
    cwd: null,
    stateDir: null,
    model: null,
    maxSubtasks: null,
    plannerTimeoutSeconds: null,
    plannerIdleTimeoutSeconds: null,
    preflight: true,
    help: false,
  }
  const rest = [...argv]
  const take = flag => {
    const value = rest.shift()
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 需要一个值`)
    return value
  }
  while (rest.length > 0) {
    const arg = rest.shift()
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--no-preflight') options.preflight = false
    else if (arg === '--backend') options.backend = take('--backend')
    else if (arg === '--agent-command') options.agentCommand = take('--agent-command')
    else if (arg === '--cwd') options.cwd = take('--cwd')
    else if (arg === '--state-dir') options.stateDir = take('--state-dir')
    else if (arg === '--model') options.model = take('--model')
    else if (arg === '--max-subtasks') {
      const raw = take('--max-subtasks')
      const number = Number(raw)
      if (!Number.isInteger(number) || number < 1) throw new Error('--max-subtasks 需要正整数')
      options.maxSubtasks = number
    } else if (arg === '--planner-timeout') {
      const raw = take('--planner-timeout')
      const number = Number(raw)
      if (!Number.isFinite(number) || number < 0 || number > 3600) {
        throw new Error('--planner-timeout 需要 0 到 3600 之间的秒数')
      }
      options.plannerTimeoutSeconds = number
    } else if (arg === '--planner-idle-timeout') {
      const raw = take('--planner-idle-timeout')
      const number = Number(raw)
      if (!Number.isFinite(number) || number < 0 || number > 3600) {
        throw new Error('--planner-idle-timeout 需要 0 到 3600 之间的秒数')
      }
      options.plannerIdleTimeoutSeconds = number
    } else {
      throw new Error(`未知参数 ${arg}`)
    }
  }
  return options
}

export async function readVersion() {
  try {
    const raw = await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8')
    return JSON.parse(raw).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * Start the server and keep the process alive until the client closes stdin.
 * Returns the exit code instead of calling `process.exit`, so bin wrappers stay
 * testable.
 */
export async function runMcp(argv = [], {
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let options
  try {
    options = parseMcpArgs(argv)
  } catch (error) {
    stderr.write(`${error.message}\n\n${USAGE}\n`)
    return 2
  }
  if (options.help) {
    stderr.write(`${USAGE}\n`)
    return 0
  }
  const log = message => stderr.write(`[teamlead] ${message}\n`)
  let runtime
  try {
    runtime = await createStandaloneRuntime({
      config: resolveConfig({
        ...(options.maxSubtasks ? { maxSubtasks: options.maxSubtasks } : {}),
        ...(options.plannerTimeoutSeconds !== null
          ? { plannerTimeoutSeconds: options.plannerTimeoutSeconds }
          : {}),
        ...(options.plannerIdleTimeoutSeconds !== null
          ? { plannerIdleTimeoutSeconds: options.plannerIdleTimeoutSeconds }
          : {}),
      }),
      stateDir: options.stateDir ?? undefined,
      // Same rule as the CLI: only an explicit --cwd overrides the directory
      // recorded with a run, so a resume works in the tree it was started in.
      cwd: options.cwd ?? undefined,
      backend: options.backend ?? undefined,
      commandLine: options.agentCommand ?? undefined,
      model: options.model ?? undefined,
      log,
    }).init()
  } catch (error) {
    log(`启动失败：${error?.message ?? error}`)
    return 1
  }
  const server = serveStdio({
    runtime,
    input: stdin,
    output: stdout,
    serverInfo: { name: 'teamlead', version: await readVersion() },
    log,
    // A custom command has no named login/gateway to diagnose; let the run itself
    // surface failures there, matching the CLI's --agent-command behaviour.
    preflight: options.preflight && !hasCustomAgentCommand({
      backend: options.backend,
      agentCommand: options.agentCommand,
      env: process.env,
    }) ? undefined : async () => ({ ok: true }),
    preflightOptions: {
      backend: options.backend ?? null,
      cwd: path.resolve(options.cwd ?? process.cwd()),
      log,
    },
  })
  await new Promise(resolve => {
    stdin.once('end', resolve)
    stdin.once('close', resolve)
  })
  // Answers already being computed still belong to the client that asked; let
  // them finish before the process is allowed to exit.
  await server.quiesce()
  server.close()
  return 0
}

/**
 * Whether this file is the process entry point.
 *
 * npm links bins as symlinks on POSIX, so `process.argv[1]` is the link while
 * `import.meta.url` is already the real file. Comparing the resolved paths
 * without following the link made an `npx` MCP launch answer nothing at all.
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
  runMcp(process.argv.slice(2)).then(code => {
    process.exitCode = code
  }).catch(error => {
    process.stderr.write(`${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
