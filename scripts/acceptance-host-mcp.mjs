#!/usr/bin/env node
/**
 * Real coding-agent host acceptance for the teamlead MCP server.
 *
 * Unlike test/mcp-server.test.mjs this starts the installed host CLI. It is
 * intentionally excluded from npm test. Setup mode needs no model login;
 * list/run modes need a logged-in model and quota.
 *
 *   node scripts/acceptance-host-mcp.mjs --host codex --mode run
 *   node scripts/acceptance-host-mcp.mjs --host claude --mode list
 *   node scripts/acceptance-host-mcp.mjs --host codex --mode setup
 *
 * Codex gets an isolated CODEX_HOME outside the evidence directory and a copy
 * of auth.json; the whole temporary home is removed on exit. Claude gets a
 * temporary strict MCP config and does not read or modify ~/.claude.json.
 * No auth/config content is written to evidence.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { resolveHostPath } from '../lib/setup.js'
import {
  containsConfigBlock,
  hostFailureReason,
  hostProcessSucceeded,
  isSuccessfulCall,
  parseHostToolCalls,
  redactEvidence,
  runIdFromCall,
  validateHostDiscovery,
  validateStatusCall,
} from './host-acceptance-evidence.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const setupBin = path.join(root, 'bin', 'teamlead.js')
const mcpBin = path.join(root, 'bin', 'teamlead-mcp.js')

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
function flag(name) {
  return process.argv.includes(name)
}
if (flag('--help') || flag('-h')) {
  console.log(`用法：node scripts/acceptance-host-mcp.mjs --host codex|claude [--mode setup|list|run]
  --mode setup       只验证 setup、发现和 MCP 握手，不调用模型（默认 list）
  --dir <目录>       证据目录（默认系统临时目录，始终保留）
  --timeout <秒>     宿主模型调用上限（默认 900）`)
  process.exit(0)
}

const host = arg('--host', 'codex')
const mode = arg('--mode', 'list')
const timeoutSeconds = Number(arg('--timeout', '900'))
const evidenceDir = path.resolve(arg('--dir', path.join(
  process.env.TEAMLEAD_EVAL_TMP ?? os.tmpdir(),
  `teamlead-host-${host}-${Date.now()}`,
)))
const workspace = path.join(evidenceDir, 'workspace')
const stateDir = path.join(evidenceDir, 'state')
const tempParent = process.env.TEAMLEAD_EVAL_TMP?.trim() || os.tmpdir()
await fsp.mkdir(tempParent, { recursive: true })
await fsp.mkdir(workspace, { recursive: true })
await fsp.mkdir(stateDir, { recursive: true })
assert.ok(['codex', 'claude'].includes(host), '--host 只能是 codex 或 claude')
assert.ok(['setup', 'list', 'run'].includes(mode), '--mode 只能是 setup、list 或 run')

const evidence = {
  ok: false,
  host,
  mode,
  checkedAt: new Date().toISOString(),
  layers: {
    setup: null,
    discovery: null,
    handshake: null,
    hostToolCall: null,
    realRun: null,
  },
  blockers: [],
  evidenceDir,
}
const startedAt = Date.now()

async function runProcess(command, args, options = {}) {
  const {
    cwd = workspace,
    env = process.env,
    input = null,
    timeoutMs = timeoutSeconds * 1000,
    shell = false,
  } = options
  return new Promise(resolve => {
    // Build a single command line when a shell is required (Windows .cmd
    // shim). Passing args together with shell:true triggers Node's DEP0190;
    // quote each argument instead of leaving the evidence path unescaped.
    const executable = shell && process.platform === 'win32'
      ? [command, ...args].map(value => `"${String(value).replaceAll('"', '\\"')}"`).join(' ')
      : command
    const child = spawn(executable, shell ? [] : args, {
      cwd,
      env,
      shell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let killTimer = null
    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      // A shell-shimmed CLI spawns claude.exe, MCP node and workers. Kill the
      // whole Windows process tree; other platforms only have the direct child.
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        }).on('error', () => child.kill('SIGKILL'))
      } else child.kill('SIGKILL')
      killTimer = setTimeout(() => finish(null, null, new Error(`timeout after ${timeoutMs}ms`)), 5000)
    }, timeoutMs)
    function finish(code, signal, error = null) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve({
        code,
        signal,
        stdout,
        stderr,
        error: timedOut ? new Error(`timeout after ${timeoutMs}ms`) : error,
        timedOut,
      })
    }
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', error => finish(null, null, error))
    child.on('close', (code, signal) => finish(code, signal))
    if (input !== null) child.stdin.end(input)
    else child.stdin.end()
  })
}

function runHost(args, options = {}) {
  const windowsClaude = process.platform === 'win32' && host === 'claude'
  return runProcess(windowsClaude ? 'claude.cmd' : host, args, {
    ...options,
    shell: windowsClaude,
  })
}

async function save(name, text) {
  await fsp.writeFile(path.join(evidenceDir, name), redactEvidence(text), 'utf8')
}

function mcpConfig() {
  return {
    mcpServers: {
      teamlead: {
        command: process.execPath,
        args: [mcpBin, '--backend', host, '--cwd', workspace, '--state-dir', stateDir],
      },
    },
  }
}

async function protocolHandshake() {
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'host-acceptance', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'teamlead_list', arguments: { limit: 1 } } },
  ]
  const input = `${messages.map(message => JSON.stringify(message)).join('\n')}\n`
  const result = await runProcess(process.execPath, [mcpBin, '--backend', host, '--cwd', workspace, '--state-dir', stateDir], {
    input,
    timeoutMs: 60_000,
  })
  const responses = result.stdout.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
  const initialize = responses.find(message => message.id === 1)
  const tools = responses.find(message => message.id === 2)
  const list = responses.find(message => message.id === 3)
  assert.equal(result.code, 0, `MCP stdio exit ${result.code}: ${redactEvidence(result.stderr).slice(-500)}`)
  assert.equal(initialize?.result?.serverInfo?.name, 'teamlead')
  assert.ok(tools?.result?.tools?.some(tool => tool.name === 'teamlead_run'))
  assert.ok(list && !list.error, `teamlead_list RPC failed: ${JSON.stringify(list?.error ?? null)}`)
  assert.equal(list?.result?.isError, undefined)
  assert.ok(Array.isArray(list?.result?.structuredContent?.runs), 'teamlead_list returned no structured runs array')
  return {
    ok: true,
    version: initialize.result.serverInfo.version,
    toolCount: tools.result.tools.length,
    listCount: list.result.structuredContent.runs.length,
  }
}

let codexHome = null
let claudeHome = null
let claudeConfigDir = null
let env = { ...process.env }
if (host === 'codex') {
  codexHome = await fsp.mkdtemp(path.join(tempParent, 'teamlead-codex-home-'))
  // Synchronous cleanup also covers early errors and normal process exit.
  process.on('exit', () => rmSync(codexHome, { recursive: true, force: true, maxRetries: 3 }))
  const sourceHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')
  for (const file of ['auth.json', 'config.toml']) {
    try {
      await fsp.copyFile(path.join(sourceHome, file), path.join(codexHome, file))
    } catch (error) {
      if (error.code !== 'ENOENT' || file === 'auth.json') throw error
    }
  }
  env.CODEX_HOME = codexHome
  env.RUST_LOG = 'error'
} else {
  const configPath = path.join(evidenceDir, 'claude-mcp.json')
  await fsp.writeFile(configPath, JSON.stringify(mcpConfig(), null, 2), 'utf8')
  claudeHome = await fsp.mkdtemp(path.join(tempParent, 'teamlead-claude-home-'))
  process.on('exit', () => rmSync(claudeHome, { recursive: true, force: true, maxRetries: 3 }))
  claudeConfigDir = path.join(claudeHome, '.claude')
  await fsp.mkdir(claudeConfigDir, { recursive: true })
  // With CLAUDE_CONFIG_DIR set, Claude reads <dir>/.claude.json. Keep HOME
  // isolated too, but put setup's config in the directory the host discovers.
  env = {
    ...env,
    HOME: claudeHome,
    USERPROFILE: claudeHome,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
  }
  // Reuse OAuth credentials only inside the disposable profile when present;
  // all transcripts, project history and config writes stay outside the real
  // ~/.claude.json and ~/.claude directories.
  try {
    const sourceClaudeDir = process.env.CLAUDE_CONFIG_DIR?.trim()
      ? resolveHostPath(process.env.CLAUDE_CONFIG_DIR)
      : path.join(os.homedir(), '.claude')
    await fsp.copyFile(path.join(sourceClaudeDir, '.credentials.json'), path.join(claudeConfigDir, '.credentials.json'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

if (!flag('--skip-setup')) {
  try {
    const setupEnv = env
    if (host === 'claude') {
      await fsp.writeFile(path.join(claudeConfigDir, '.claude.json'), JSON.stringify({
        projects: { acceptance: { history: [] } },
        theme: 'acceptance-dark',
        mcpServers: { other: { command: 'other-acceptance-server', args: ['--keep'] } },
      }, null, 2), 'utf8')
    }
    const setupArgs = [
      setupBin, 'setup', '--host', host, '--backend', host,
      '--cwd', workspace, '--state-dir', stateDir, '--no-agents-md',
    ]
    const configFile = host === 'codex'
      ? path.join(codexHome, 'config.toml')
      : path.join(claudeConfigDir, '.claude.json')
    const instructionsFile = host === 'codex'
      ? path.join(codexHome, 'AGENTS.md')
      : path.join(claudeConfigDir, 'CLAUDE.md')
    const otherTable = '[mcp_servers.teamlead-acceptance-other]\ncommand = "node"\nargs = ["--version"]\n'
    if (host === 'codex') {
      const existing = await fsp.readFile(configFile, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      const seed = `${existing.replaceAll('\r\n', '\n')}\n${otherTable}`
      await fsp.writeFile(configFile, seed.replaceAll('\n', '\r\n'), 'utf8')
    }
    const instructionsBefore = '# teamlead acceptance\n\nKeep these instruction bytes unchanged.\n'
    await fsp.writeFile(instructionsFile, instructionsBefore, 'utf8')
    const beforeDryRun = await fsp.readFile(configFile)
    const beforeDocument = host === 'claude' ? JSON.parse(beforeDryRun.toString('utf8')) : null
    const dryRun = await runProcess(process.execPath, [...setupArgs, '--dry-run'], { env: setupEnv, timeoutMs: 60_000 })
    const afterDryRun = await fsp.readFile(configFile)
    assert.equal(dryRun.code, 0, `dry-run failed: ${dryRun.stderr}`)
    assert.equal(createHash('sha256').update(beforeDryRun).digest('hex'), createHash('sha256').update(afterDryRun).digest('hex'), 'dry-run modified the host config')
    assert.equal(await fsp.readFile(instructionsFile, 'utf8'), instructionsBefore, 'dry-run modified instructions')
    const setup = await runProcess(process.execPath, setupArgs, { env: setupEnv, timeoutMs: 60_000 })
    const afterFirst = await fsp.readFile(configFile)
    const second = await runProcess(process.execPath, setupArgs, { env: setupEnv, timeoutMs: 60_000 })
    const afterSecond = await fsp.readFile(configFile)
    assert.ok(afterFirst.equals(afterSecond), 'repeat setup changed the config bytes')
    assert.equal(await fsp.readFile(instructionsFile, 'utf8'), instructionsBefore, '--no-agents-md changed existing instructions')
    await save('setup-dry-run.log', `${dryRun.stdout}\n${dryRun.stderr}`)
    await save('setup-first.log', `${setup.stdout}\n${setup.stderr}`)
    await save('setup-second.log', `${second.stdout}\n${second.stderr}`)
    const configText = await fsp.readFile(configFile, 'utf8')
    const backupDir = host === 'codex' ? codexHome : claudeConfigDir
    const backupPrefix = host === 'codex' ? 'config.toml.bak-teamlead-' : '.claude.json.bak-teamlead-'
    const backups = (await fsp.readdir(backupDir)).filter(name => name.startsWith(backupPrefix))
    assert.equal(setup.code, 0, `first setup failed: ${setup.stderr}`)
    assert.equal(second.code, 0, `second setup failed: ${second.stderr}`)
    assert.match(second.stdout, /未变化/u, 'repeat setup was not idempotent')
    assert.equal(backups.length, 1, `expected one backup from the first write, found ${backups.length}`)
    const backupBytes = await fsp.readFile(path.join(backupDir, backups[0]))
    assert.ok(backupBytes.equals(beforeDryRun), 'backup does not match the exact pre-setup config bytes')
    let otherMcpPreserved = false
    if (host === 'codex') {
      assert.ok(/\[mcp_servers\.teamlead\]/u.test(configText), 'teamlead MCP table is missing')
      assert.ok(containsConfigBlock(configText, otherTable), 'setup changed another MCP table')
      const otherDiscovery = await runHost(['mcp', 'get', 'teamlead-acceptance-other'], { env: setupEnv, timeoutMs: 90_000 })
      await save('other-mcp-discovery.log', `${otherDiscovery.stdout}\n${otherDiscovery.stderr}`)
      assert.ok(hostProcessSucceeded(otherDiscovery), `other MCP discovery exited ${otherDiscovery.code}`)
      assert.match(otherDiscovery.stdout, /teamlead-acceptance-other/u)
      assert.equal(validateHostDiscovery('codex', otherDiscovery.stdout).ok, true, 'other MCP is not enabled after setup')
      otherMcpPreserved = true
    } else {
      const saved = JSON.parse(configText)
      assert.deepEqual(saved.mcpServers.other, beforeDocument.mcpServers.other, 'setup changed another MCP server')
      assert.deepEqual(saved.projects, beforeDocument.projects, 'setup removed project state')
      assert.equal(saved.theme, beforeDocument.theme, 'setup removed an unrelated top-level field')
      assert.ok(saved.mcpServers.teamlead?.args?.includes(mcpBin), 'Claude teamlead MCP args are missing')
      otherMcpPreserved = true
    }
    evidence.layers.setup = {
      ok: true,
      dryRunUnchanged: true,
      instructionsUntouched: true,
      idempotent: true,
      repeatConfigUnchanged: true,
      backupMatchesOriginal: true,
      otherMcpPreserved,
      backups: backups.length,
      isolated: true,
    }
  } catch (error) {
    const message = redactEvidence(error.message)
    evidence.layers.setup = { ok: false, error: message }
    evidence.blockers.push(`setup acceptance failed: ${message}`)
  }
}

if (!flag('--skip-setup')) {
  try {
    const discoveryArgs = host === 'claude' ? ['mcp', 'list'] : ['mcp', 'get', 'teamlead']
    const discovery = await runHost(discoveryArgs, { env, timeoutMs: 90_000 })
    await save('host-discovery.log', `${discovery.stdout}\n${discovery.stderr}`)
    assert.ok(hostProcessSucceeded(discovery), `host mcp discovery exited ${discovery.code}`)
    const discoveryResult = validateHostDiscovery(host, `${discovery.stdout}\n${discovery.stderr}`)
    assert.ok(discoveryResult.ok, `${discoveryResult.reason}: ${discoveryResult.status}`)
    evidence.layers.discovery = { ok: true, command: discoveryArgs.join(' '), status: discoveryResult.status }
  } catch (error) {
    const message = redactEvidence(error.message)
    evidence.layers.discovery = { ok: false, error: message }
    evidence.blockers.push(`host MCP discovery failed: ${message}`)
  }
}

try {
  evidence.layers.handshake = await protocolHandshake()
} catch (error) {
  evidence.blockers.push(`MCP handshake failed: ${redactEvidence(error.message)}`)
}

if (mode === 'setup') {
  evidence.ok = evidence.layers.setup?.ok === true
    && evidence.layers.discovery?.ok === true
    && evidence.layers.handshake?.ok === true
    && evidence.blockers.length === 0
  evidence.durationMs = Date.now() - startedAt
  await save('acceptance.json', JSON.stringify(evidence, null, 2))
  if (codexHome) rmSync(codexHome, { recursive: true, force: true, maxRetries: 3 })
  if (claudeHome) rmSync(claudeHome, { recursive: true, force: true, maxRetries: 3 })
  console.log(JSON.stringify({
    ok: evidence.ok,
    host,
    mode,
    layers: Object.fromEntries(Object.entries(evidence.layers).map(([key, value]) => [key, value ? value.ok : null])),
    setup: evidence.layers.setup,
    blockers: evidence.blockers.map(redactEvidence),
    evidenceDir,
  }, null, 2))
  if (!evidence.ok) process.exitCode = 1
} else {
const prompt = mode === 'list'
  ? '请调用 MCP 工具 teamlead_list，参数 {"limit":1}。不要创建 run，不要使用 shell 代替工具。完成后报告工具是否成功以及返回的 runs 数量。'
  : `请调用 MCP 工具 teamlead_run，goal 为：在当前目录创建 hello.txt，内容只有一行 teamlead-mcp-ok，然后读取该文件核对内容；不要做其他任务。maxSubtasks 传 2，waitSeconds 传 900。工具返回后，再调用 teamlead_status 查询返回的 runId，waitSeconds=0。最后只根据工具结果报告 runId、status、子任务数和文件是否正确。不要用 shell 代替 teamlead_run。`

if (mode === 'run') await fsp.rm(path.join(workspace, 'hello.txt'), { force: true })
const hostArgs = host === 'codex'
  ? ['exec', '--json', '--skip-git-repo-check', '-C', workspace, '--dangerously-bypass-approvals-and-sandbox', prompt]
  : ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', path.join(evidenceDir, 'claude-mcp.json'), '--allowedTools', 'mcp__teamlead__teamlead_list,mcp__teamlead__teamlead_run,mcp__teamlead__teamlead_status']
// The prompt travels on stdin for Claude; Codex reads its positional prompt.
const hostResult = await runHost(hostArgs, {
  env,
  input: host === 'claude' ? prompt : null,
})
await save('host-stdout.log', hostResult.stdout)
await save('host-stderr.log', hostResult.stderr)

const toolCalls = parseHostToolCalls(host, hostResult.stdout)
const successful = toolCalls.filter(isSuccessfulCall)
const listCall = successful.find(call => call.tool === 'teamlead_list')
const runCall = successful.find(call => call.tool === 'teamlead_run')
const statusCalls = successful.filter(call => call.tool === 'teamlead_status')
evidence.layers.hostToolCall = {
  ok: Boolean(mode === 'list' ? listCall : runCall),
  processOk: hostProcessSucceeded(hostResult),
  exitCode: hostResult.code,
  timedOut: hostResult.timedOut,
  calls: toolCalls.map(call => ({
    id: call.id,
    tool: call.tool,
    arguments: call.arguments,
    status: call.status,
    error: call.error ? redactEvidence(call.error).slice(-500) : null,
  })),
}

let verifiedRunId = null
if (mode === 'run' && runCall) {
  try {
    const runId = runIdFromCall(runCall)
    assert.ok(runId, 'teamlead_run result has no run id')
    verifiedRunId = runId
    const statusValidation = statusCalls
      .map(call => validateStatusCall(call, runId))
      .find(result => result.ok)
    assert.ok(statusValidation?.ok, `no teamlead_status result confirmed ${runId}: ${statusCalls.map(call => validateStatusCall(call, runId).reason).join('; ') || 'status was not called'}`)
    const runFile = path.join(stateDir, 'runs', `${runId}.json`)
    const record = JSON.parse(await fsp.readFile(runFile, 'utf8'))
    await save('run.json', JSON.stringify(record, null, 2))
    const hello = await fsp.readFile(path.join(workspace, 'hello.txt'), 'utf8')
    const explanation = (await import(pathToFileURL(path.join(root, 'lib', 'orchestrator.js')).href)).explainStatus(record, { answerChannel: 'standalone' })
    assert.equal(record.status, 'completed', `run status is ${record.status}: ${record.error ?? ''}`)
    assert.ok(record.subtasks.length >= 2, `expected at least two subtasks, got ${record.subtasks.length}`)
    assert.ok(record.subtasks.every(subtask => ['completed', 'verified'].includes(subtask.status)))
    assert.equal(hello.trim(), 'teamlead-mcp-ok')
    assert.deepEqual(explanation.blockers, [])
    evidence.layers.realRun = {
      ok: true,
      runId,
      status: record.status,
      subtasks: record.subtasks.length,
      statusToolConfirmed: true,
      blockers: explanation.blockers,
      nextSteps: explanation.nextSteps,
      hello: hello.trim(),
    }
  } catch (error) {
    const message = redactEvidence(error.message)
    evidence.layers.realRun = { ok: false, error: message }
    evidence.blockers.push(`real run verification failed: ${message}`)
  }
}

const claudeLoggedOut = /Not logged in|Please run \/login/u.test(`${hostResult.stdout}\n${hostResult.stderr}`)
if (host === 'claude' && claudeLoggedOut) {
  evidence.blockers.push('Claude Code is not logged in; MCP registration and stdio handshake can still pass, but the host model cannot make a tool call.')
} else if (!hostProcessSucceeded(hostResult)) {
  evidence.blockers.push(hostFailureReason(host, hostResult, timeoutSeconds))
} else if (!evidence.layers.hostToolCall.ok) {
  evidence.blockers.push(`host did not complete the requested MCP call (exit ${hostResult.code}); see host-stdout.log and host-stderr.log`)
}
if (mode === 'run' && runCall && !evidence.layers.realRun?.ok) {
  evidence.blockers.push('teamlead_run was called but its run/artifacts did not pass verification')
}
evidence.ok = evidence.layers.handshake?.ok
  && evidence.layers.hostToolCall?.ok
  && hostProcessSucceeded(hostResult)
  && evidence.layers.setup?.ok !== false
  && (flag('--skip-setup') || evidence.layers.discovery?.ok)
  && (mode === 'list' || evidence.layers.realRun?.ok)
  && evidence.blockers.length === 0
evidence.durationMs = Date.now() - startedAt
await save('acceptance.json', JSON.stringify(evidence, null, 2))
if (codexHome) rmSync(codexHome, { recursive: true, force: true, maxRetries: 3 })
if (claudeHome) rmSync(claudeHome, { recursive: true, force: true, maxRetries: 3 })
const summary = {
  ok: evidence.ok,
  host,
  mode,
  layers: Object.fromEntries(Object.entries(evidence.layers).map(([key, value]) => [key, value ? value.ok : null])),
  realRun: evidence.layers.realRun,
  blockers: evidence.blockers.map(redactEvidence),
  evidenceDir,
}
console.log(redactEvidence(JSON.stringify(summary, null, 2)))
if (!evidence.ok) process.exitCode = 1
}
