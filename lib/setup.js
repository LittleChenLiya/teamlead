/**
 * One-command host setup for Codex and Claude Code.
 *
 * Only teamlead's own MCP table and the marked instruction block are owned by
 * this module. Everything else is preserved byte-for-byte where possible, and
 * an existing file is copied before it is changed. Planning reads every target
 * before the first write, so an unreadable Claude config does not leave a
 * half-applied "all" setup.
 *
 * @module teamlead/setup
 */
import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_PRESETS } from './agent-cli.js'

export const SETUP_BEGIN = '<!-- teamlead:begin -->'
export const SETUP_END = '<!-- teamlead:end -->'
const INSTRUCTION_HEADING = '## teamlead 自动调度'
const LEGACY_HEADING = '## teamlead Scheduling'

export const SETUP_USAGE = `用法：teamlead setup [选项]

把 teamlead 注册为 Codex / Claude Code 的 MCP 服务，并写入自动调度规则。

  --host <宿主>       codex、claude 或 all（默认 all）
  --backend <名字>    子 agent：claude / codex / opencode；默认按宿主选择
  --cwd <目录>        固定 MCP 运行目录（默认跟随宿主启动时的目录）
  --state-dir <目录>  运行状态目录（默认 ~/.teamlead/state）
  --dry-run           只显示会改哪些文件，不创建、不写入、不备份
  --no-agents-md      只注册 MCP，不修改全局 AGENTS.md / CLAUDE.md
  --force             Claude 配置无法解析时，备份后重建（会丢失其中其他配置）
  -h, --help          打印这段说明

修改前会备份已有文件。重复执行只更新 teamlead 自己的配置块。
CODEX_HOME 可改变 Codex 配置目录；CLAUDE_CONFIG_DIR 可改变 Claude 的 .claude.json 与指令目录。`

export class SetupError extends Error {}

/** Parse `teamlead setup` flags without inheriting unrelated run flags. */
export function parseSetupArgs(argv) {
  const options = {
    host: 'all',
    backend: null,
    cwd: null,
    stateDir: null,
    dryRun: false,
    agentsMd: true,
    force: false,
    help: false,
  }
  const rest = [...argv]
  const take = flag => {
    const value = rest.shift()
    if (value === undefined || value.startsWith('--')) throw new SetupError(`${flag} 需要一个值`)
    return value
  }
  while (rest.length > 0) {
    const arg = rest.shift()
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--no-agents-md') options.agentsMd = false
    else if (arg === '--force') options.force = true
    else if (arg === '--host') {
      options.host = take('--host')
      if (!['codex', 'claude', 'all'].includes(options.host)) {
        throw new SetupError('--host 只能是 codex、claude 或 all')
      }
    } else if (arg === '--backend') {
      options.backend = take('--backend')
      if (!Object.hasOwn(AGENT_PRESETS, options.backend)) {
        throw new SetupError(`未知 backend "${options.backend}"；可选：${Object.keys(AGENT_PRESETS).join(', ')}`)
      }
    } else if (arg === '--cwd') options.cwd = take('--cwd')
    else if (arg === '--state-dir') options.stateDir = take('--state-dir')
    else if (arg.startsWith('--')) throw new SetupError(`未知参数 ${arg}`)
    else throw new SetupError(`多出来的参数：${arg}`)
  }
  return options
}

function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

/**
 * Git Bash/MSYS exports paths such as /c/Users/alice. Node's path.resolve
 * would turn that into D:\c\Users\alice, so translate the drive-prefixed form
 * before resolving. A rootless MSYS path has no reliable Windows mapping and
 * is rejected instead of silently writing to the wrong directory.
 */
export function resolveHostPath(value, { platform = process.platform } = {}) {
  const text = String(value ?? '').trim()
  if (!text) return null
  if (platform === 'win32' && text.startsWith('/')) {
    const drive = /^\/([a-zA-Z])(?:\/(.*))?$/u.exec(text)
    if (!drive) {
      throw new SetupError(`无法把 MSYS 路径 "${text}" 转成 Windows 路径；请使用 C:/Users/... 形式`)
    }
    const rest = drive[2] ? `\\${drive[2].replaceAll('/', '\\')}` : '\\'
    return path.win32.resolve(`${drive[1].toUpperCase()}:${rest}`)
  }
  return pathFor(platform).resolve(text)
}

function homeDir(env, platform) {
  const configured = env.HOME || env.USERPROFILE
  return configured ? resolveHostPath(configured, { platform }) : os.homedir()
}

/** Resolve all target paths once; tests can inject a temporary home/env. */
export function resolveSetupPaths(options = {}, env = process.env, { platform = process.platform } = {}) {
  const host = pathFor(platform)
  const home = options.home ? resolveHostPath(options.home, { platform }) : homeDir(env, platform)
  const codexHome = options.codexHome
    ? resolveHostPath(options.codexHome, { platform })
    : env.CODEX_HOME?.trim() ? resolveHostPath(env.CODEX_HOME, { platform }) : host.join(home, '.codex')
  // Claude Code uses CLAUDE_CONFIG_DIR for both .claude.json and the .claude
  // data directory. An explicit --claude-json/--claude-dir equivalent from the
  // API still wins; the CLI currently exposes only the environment variable.
  const claudeConfigHome = env.CLAUDE_CONFIG_DIR?.trim() ? resolveHostPath(env.CLAUDE_CONFIG_DIR, { platform }) : null
  const claudeJson = options.claudeJson
    ? resolveHostPath(options.claudeJson, { platform })
    : host.join(claudeConfigHome ?? home, '.claude.json')
  const claudeDir = options.claudeDir
    ? resolveHostPath(options.claudeDir, { platform })
    : claudeConfigHome ?? host.join(home, '.claude')
  return {
    codex: {
      config: host.join(codexHome, 'config.toml'),
      instructions: host.join(codexHome, 'AGENTS.md'),
      remove: 'codex mcp remove teamlead',
    },
    claude: {
      config: claudeJson,
      instructions: host.join(claudeDir, 'CLAUDE.md'),
      remove: 'claude mcp remove teamlead',
    },
  }
}

function mcpArgs(options, backend) {
  const server = fileURLToPath(new URL('../bin/teamlead-mcp.js', import.meta.url))
  const args = [server, '--backend', backend]
  if (options.cwd) args.push('--cwd', path.resolve(options.cwd))
  if (options.stateDir) args.push('--state-dir', path.resolve(options.stateDir))
  return args
}

function tomlString(value) {
  // JSON strings are valid basic TOML strings for the escapes and Unicode used
  // by Windows paths. Keeping one encoder avoids hand-rolled backslash bugs.
  return JSON.stringify(value)
}

function renderCodexTable(options, backend, eol) {
  const lines = [
    '[mcp_servers.teamlead]',
    `command = ${tomlString(process.execPath)}`,
    `args = [${mcpArgs(options, backend).map(tomlString).join(', ')}]`,
  ]
  return lines.join(eol)
}

function tableHeader(line) {
  const match = /^\s*(\[\[?)([^\]]+?)\s*\]\]?\s*(?:#.*)?$/u.exec(line)
  if (!match) return null
  return { array: match[1] === '[[', key: match[2].trim() }
}

/**
 * Decode dotted key segments without joining them. Segment boundaries matter:
 * ["mcp_servers.teamlead"] is one literal top-level key, while
 * [mcp_servers."teamlead.env"] is a server literally named "teamlead.env".
 */
export function normalizeTomlKey(key) {
  const segments = []
  const pattern = /\s*(?:"((?:\\.|[^"])*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/gu
  let consumed = ''
  let match
  while ((match = pattern.exec(key)) !== null) {
    let segment
    if (match[1] !== undefined) {
      try {
        segment = JSON.parse(`"${match[1]}"`)
      } catch {
        segment = match[1]
      }
    } else {
      segment = match[2] !== undefined ? match[2] : match[3]
    }
    segments.push(segment)
    consumed += match[0]
  }
  if (consumed.replace(/\s/gu, '') !== key.replace(/\s/gu, '') || segments.length === 0) return null
  return segments
}

function ownedTable(header) {
  const key = header?.key ? normalizeTomlKey(header.key) : null
  return key?.length >= 2
    && key[0] === 'mcp_servers'
    && key[1] === 'teamlead'
}

function assignmentKey(line) {
  const match = /^\s*((?:"(?:\\.|[^"])*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:\\.|[^"])*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=\s*(.*)$/u.exec(line)
  if (!match) return null
  return { segments: normalizeTomlKey(match[1]), value: match[2] }
}

/** Refuse a multiline teamlead value rather than deleting only its first line. */
function assertSingleLineTomlValue(value) {
  const text = String(value ?? '').trim()
  let quote = null
  let escaped = false
  let depth = 0
  for (const char of text) {
    if (quote) {
      if (quote === '"' && escaped) escaped = false
      else if (quote === '"' && char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '#') break
    if (char === '"' || char === "'") quote = char
    else if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') depth -= 1
  }
  if (quote || depth !== 0 || !text) {
    throw new SetupError('检测到跨行的 teamlead MCP 配置，无法安全更新；请先手动移除 [mcp_servers] 下的 teamlead 项后重试')
  }
}

/** Replace every teamlead table, including quoted keys and array-table boundaries. */
export function updateCodexToml(raw, block, eol = '\n') {
  const text = String(raw ?? '')
  const newline = eol === '\r\n' ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/u)
  const kept = []
  let inMcpServers = false
  let atRoot = true
  let removing = false
  let sawOwned = false

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const header = tableHeader(line)
    if (header) {
      const key = normalizeTomlKey(header.key)
      atRoot = false
      inMcpServers = key?.length === 1 && key[0] === 'mcp_servers'
      if (ownedTable(header)) {
        removing = true
        sawOwned = true
        continue
      }
      // Any other table, including [[hooks]], ends the removed owned section.
      removing = false
      kept.push(line)
      continue
    }
    if (removing) continue
    const assignment = assignmentKey(line)
    if (inMcpServers && assignment?.segments?.[0] === 'teamlead') {
      assertSingleLineTomlValue(assignment.value)
      sawOwned = true
      continue
    }
    if (atRoot && assignment?.segments?.[0] === 'mcp_servers') {
      const segments = assignment.segments
      if (segments.length >= 3 && segments[1] === 'teamlead') {
        assertSingleLineTomlValue(assignment.value)
        sawOwned = true
        continue
      }
      if (segments.length === 2 && segments[1] === 'teamlead') {
        // Root `mcp_servers.teamlead = {...}` is a direct owned table.
        assertSingleLineTomlValue(assignment.value)
        sawOwned = true
        continue
      }
      if (segments.length === 1) {
        // An empty inline table can be replaced safely. A non-empty one cannot
        // gain a [mcp_servers.teamlead] subtable under TOML semantics, and
        // rewriting it could delete unrelated servers: refuse instead.
        assertSingleLineTomlValue(assignment.value)
        if (/^\{\s*\}(?:\s*#.*)?$/u.test(assignment.value.trim())) {
          sawOwned = true
          continue
        }
        throw new SetupError('检测到根级 mcp_servers 内联值不是空表，无法安全追加 teamlead 子表；请先将其改写为 [mcp_servers] 等普通表后重试')
      }
    }
    kept.push(line)
  }

  const blockLines = block.split(/\r?\n/u)
  if (sawOwned) {
    while (kept.length > 0 && kept.at(-1).trim() === '') kept.pop()
    // Preserve the section that followed the old table with one blank line.
    const updated = kept.length > 0 ? [...kept, '', ...blockLines] : blockLines
    return ensureFinalNewline(updated.join(newline), newline)
  }

  while (kept.length > 0 && kept.at(-1).trim() === '') kept.pop()
  const prefix = kept.length > 0 ? [...kept, ''] : []
  return ensureFinalNewline([...prefix, ...blockLines].join(newline), newline)
}

function ensureFinalNewline(text, eol) {
  if (!text) return ''
  return /(?:\r?\n)$/u.test(text) ? text : `${text}${eol}`
}

const RULE_BODY = `
${INSTRUCTION_HEADING}

当 teamlead MCP 工具可用时，按下面的边界使用：

- 一个目标包含两条以上独立工作线、需要跨多个文件/模块、会运行较久，或要求留下文件和汇总报告时，无需用户点名，直接调用 \`teamlead_run\`。用一句话说明已开始，然后用 \`teamlead_status\` 等待并读取报告。
- 单个问答、一次小改动、查询当前对话或只需要解释时，直接完成，不要起 run。
- 用户明确说本次不要使用 teamlead 时，直接完成。
- 如果你看到“分配给你的子任务”“只需要文字答复的子任务”等执行者提示，你是子 agent：用现有工具完成任务，绝不调用 \`teamlead_run\`、\`teamlead_resume\`、\`superagent_*\` 或其他编排工具。
- 预检返回登录、网关或额度错误时，转述原因和修复建议，不要反复重试同一个调用。
`.trim()

/** Insert or replace the marked block; also migrates our old English section. */
export function updateInstructions(raw, eol = '\n') {
  const newline = eol === '\r\n' ? '\r\n' : '\n'
  const original = String(raw ?? '')
  const block = `${SETUP_BEGIN}${newline}${RULE_BODY.split('\n').join(newline)}${newline}${SETUP_END}`
  const marked = new RegExp(`${escapeRegExp(SETUP_BEGIN)}[\\s\\S]*?${escapeRegExp(SETUP_END)}`, 'u')
  let next = original
  if (marked.test(next)) {
    next = next.replace(marked, block)
  } else {
    const legacyStart = next.indexOf(LEGACY_HEADING)
    if (legacyStart >= 0 && next.includes('teamlead_run', legacyStart)) {
      const after = next.slice(legacyStart + LEGACY_HEADING.length)
      const nextHeading = /^##\s+/mu.exec(after)
      const legacyEnd = nextHeading ? legacyStart + LEGACY_HEADING.length + nextHeading.index : next.length
      const before = next.slice(0, legacyStart).replace(/\s*$/u, '')
      const following = next.slice(legacyEnd).replace(/^\s*/u, '')
      next = `${before}${newline}${newline}${block}${following ? `${newline}${newline}${following}` : `${newline}`}`
    } else {
      const separator = next.trim() ? `${/(?:\r?\n){2}$/u.test(next) ? '' : `${newline}${newline}`}` : ''
      next = `${next}${separator}${block}${newline}`
    }
  }
  return ensureFinalNewline(next, newline)
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

async function readOptional(file) {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function eolOf(raw) {
  return typeof raw === 'string' && raw.includes('\r\n') ? '\r\n' : '\n'
}

/**
 * Read all selected targets and compute their next contents. No writes happen
 * here, which also makes --dry-run a true preview.
 */
export async function planSetup(options = {}, env = process.env) {
  const paths = resolveSetupPaths(options, env)
  const hosts = options.host === 'all' ? ['codex', 'claude'] : [options.host ?? 'all']
  const changes = []
  const warnings = []
  for (const host of hosts) {
    if (!paths[host]) throw new SetupError(`不支持的宿主 ${host}`)
    const backend = options.backend ?? (host === 'codex' ? 'codex' : 'claude')
    const target = paths[host]

    if (host === 'codex') {
      const raw = await readOptional(target.config)
      const eol = eolOf(raw)
      const next = updateCodexToml(raw, renderCodexTable(options, backend, eol), eol)
      changes.push(makeChange(host, 'mcp', target.config, raw, next))
    } else {
      const raw = await readOptional(target.config)
      let document = {}
      let parsed = true
      if (raw !== null && raw.trim()) {
        try {
          document = JSON.parse(raw)
          if (!document || typeof document !== 'object' || Array.isArray(document)) {
            throw new Error('顶层必须是 JSON 对象')
          }
        } catch (error) {
          if (!options.force) {
            throw new SetupError(`${target.config} 不是有效 JSON，已停止且没有改动。请先修复；确认要重建可加 --force（原文件会备份）。解析错误：${error.message}`)
          }
          parsed = false
          warnings.push(`${target.config} 无法解析；--force 将备份后重建，其他内容不会保留在新文件里。`)
          document = {}
        }
      }
      const servers = document.mcpServers && typeof document.mcpServers === 'object' && !Array.isArray(document.mcpServers)
        ? document.mcpServers
        : {}
      const nextDocument = { ...document, mcpServers: { ...servers, teamlead: mcpConfig(options, backend) } }
      const next = `${JSON.stringify(nextDocument, null, 2)}\n`
      changes.push(makeChange(host, 'mcp', target.config, raw, next, { parsed }))
    }

    if (options.agentsMd !== false) {
      const raw = await readOptional(target.instructions)
      const next = updateInstructions(raw, eolOf(raw))
      changes.push(makeChange(host, 'instructions', target.instructions, raw, next))
    }
  }
  return { hosts, changes, warnings, paths }
}

function mcpConfig(options, backend) {
  return {
    command: process.execPath,
    args: mcpArgs(options, backend),
  }
}

function makeChange(host, kind, file, previous, next, extra = {}) {
  const action = previous === null ? 'create' : previous === next ? 'unchanged' : 'update'
  return { host, kind, file, previous, next, action, ...extra }
}

async function backup(file, previous) {
  if (previous === null) return null
  const stamp = new Date().toISOString().replace(/[^0-9]/gu, '').slice(0, 14)
  let candidate = `${file}.bak-teamlead-${stamp}`
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await fsp.access(candidate)
      candidate = `${file}.bak-teamlead-${stamp}-${randomUUID().slice(0, 6)}`
    } catch {
      break
    }
  }
  await fsp.copyFile(file, candidate)
  return candidate
}

/** Execute a plan. Dry-run returns the same actions without touching disk. */
export async function applySetup(options = {}, env = process.env) {
  const plan = await planSetup(options, env)
  if (options.dryRun) return { ...plan, changes: plan.changes.map(item => ({ ...item, backup: null })) }
  for (const change of plan.changes) {
    if (change.action === 'unchanged') continue
    await fsp.mkdir(path.dirname(change.file), { recursive: true })
    change.backup = await backup(change.file, change.previous)
    await fsp.writeFile(change.file, change.next, 'utf8')
  }
  return plan
}

/** CLI rendering; returns the process exit code. */
export async function runSetup(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  let options
  try {
    options = parseSetupArgs(argv)
  } catch (error) {
    stderr.write(`${error.message}\n\n${SETUP_USAGE}\n`)
    return 2
  }
  if (options.help) {
    stdout.write(`${SETUP_USAGE}\n`)
    return 0
  }
  let result
  try {
    result = await applySetup(options, env)
  } catch (error) {
    stderr.write(`setup 未完成：${error.message}\n`)
    return 1
  }
  const verb = options.dryRun ? '将' : ''
  for (const warning of result.warnings) stderr.write(`[teamlead] 警告：${warning}\n`)
  for (const change of result.changes) {
    const label = change.kind === 'mcp' ? 'MCP 配置' : '自动调度规则'
    const action = { create: '创建', update: '更新', unchanged: '未变化' }[change.action]
    stdout.write(`${options.dryRun ? '[dry-run] ' : ''}${change.host} ${label}：${verb}${action} ${change.file}\n`)
    if (change.backup) stdout.write(`  备份：${change.backup}\n`)
  }
  if (!options.dryRun && result.changes.every(item => item.action === 'unchanged')) {
    stdout.write('没有需要修改的内容。\n')
  }
  stdout.write('\n重启对应宿主后，直接描述多工作流目标即可，不必点名 teamlead。\n')
  if (options.agentsMd === false) stdout.write('本次未修改全局指令；需要时去掉 --no-agents-md 再运行。\n')
  else stdout.write('不想自动派活：删除指令文件中 teamlead 标记块，或以后 setup 加 --no-agents-md。\n')
  for (const host of result.hosts) stdout.write(`移除 ${host} 的 MCP：${result.paths[host].remove}\n`)
  return 0
}
