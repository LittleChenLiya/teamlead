#!/usr/bin/env node
/**
 * Deterministic first-run evaluation.
 *
 * Each case drives the real CLI/bin entry point with the fake agent backend,
 * isolated state and a non-git workspace. No network or model quota is involved.
 * Run it with `npm run eval:first-run`; `npm test` does not spawn it, `npm run
 * check` runs it once after the test suite and CI runs `npm run check`, so any
 * failing scenario exits 1 and turns the build red. `--json` prints a
 * machine-readable summary, `--only=<case>` runs one scenario. It proves the CLI
 * paths, not model quality: real backends, the DSH host and the UI are covered
 * by the acceptance commands instead.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const teamleadBin = path.join(root, 'bin', 'teamlead.js')
const fixture = path.join(root, 'test', 'fixtures', 'fake-agent-cli.mjs')
const agentCommand = `"${process.execPath}" "${fixture}"`

function tempRoot() {
  // Honour the platform temp dir so a run that only exports TMPDIR does not
  // write into the repository through the qa/ fallback.
  const configured = process.env.TEAMLEAD_EVAL_TMP ?? process.env.TEMP ?? process.env.TMP ?? os.tmpdir()
  return path.resolve(configured)
}

async function runCli(args, { env = {}, timeoutMs = 120_000 } = {}) {
  const child = spawn(process.execPath, [teamleadBin, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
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
      reject(new Error(`CLI timed out after ${timeoutMs}ms\n${stderr}`))
    }, timeoutMs)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
  return done
}

export async function withWorkspace(fn) {
  await mkdir(tempRoot(), { recursive: true })
  const base = await mkdtemp(path.join(tempRoot(), 'teamlead-eval-'))
  const stateDir = path.join(base, 'state')
  const cwd = path.join(base, 'workspace')
  await mkdir(cwd, { recursive: true })
  try {
    return await fn({ base, stateDir, cwd })
  } finally {
    // Never `return` from finally: doing so silently discards an assertion
    // error thrown by fn(), which would report a failed scenario as PASS.
    if (process.env.TEAMLEAD_EVAL_KEEP === '1') {
      process.stderr.write(`[eval] kept workspace: ${base}\n`)
    } else {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          await rm(base, { recursive: true, force: true })
          break
        } catch {
          await new Promise(resolve => setTimeout(resolve, 250))
        }
      }
    }
  }
}

function parseRun(result) {
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`expected JSON run record, got stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  }
}

async function evaluateQuick() {
  return withWorkspace(async ({ stateDir, cwd }) => {
    const result = await runCli([
      'run', '两个独立问题', '--agent-command', agentCommand,
      '--state-dir', stateDir, '--cwd', cwd, '--wait', '90', '--json', '--no-preflight',
    ], { env: { FAKE_PLAN_MODE: 'quick' } })
    assert.equal(result.code, 0, `exit ${result.code}: ${result.stderr}`)
    const run = parseRun(result)
    assert.equal(run.status, 'completed', run.error ?? 'run did not complete')
    const quick = run.subtasks.filter(item => item.quick)
    assert.equal(quick.length, 1, `expected one quick subtask, got ${quick.length}`)
    assert.equal(quick[0].status, 'completed', `quick status ${quick[0].status}`)
    assert.match(quick[0].result ?? '', /快速答复/u)
    assert.equal(typeof run.report, 'string', 'run record is missing the merged report')
    assert.match(run.report, /合并结果/u, 'merged report does not contain the fake worker outcome')
  })
}

async function evaluateMulti() {
  return withWorkspace(async ({ stateDir, cwd }) => {
    const result = await runCli([
      'run', '整理资料并起草说明', '--agent-command', agentCommand,
      '--state-dir', stateDir, '--cwd', cwd, '--wait', '90', '--json', '--no-preflight',
    ], { env: { FAKE_PLAN_MODE: 'multi' } })
    assert.equal(result.code, 0, `exit ${result.code}: ${result.stderr}`)
    const run = parseRun(result)
    assert.equal(run.status, 'completed', run.error ?? 'run did not complete')
    assert.equal(run.subtasks.length, 2, `expected two subtasks, got ${run.subtasks.length}`)
    assert.ok(run.subtasks.every(item => item.status === 'completed'), 'not every worker completed')
  })
}

async function evaluateDeliverable({ expectFailure = false } = {}) {
  return withWorkspace(async ({ stateDir, cwd }) => {
    const result = await runCli([
      'run', '写一份报告', '--agent-command', agentCommand,
      '--state-dir', stateDir, '--cwd', cwd, '--wait', '90', '--json', '--no-preflight',
    ], {
      env: {
        FAKE_PLAN_MODE: 'deliverable',
        ...(expectFailure ? { FAKE_REPORT_SHORT: '1' } : {}),
      },
    })
    const run = parseRun(result)
    const subtask = run.subtasks[0]
    assert.ok(subtask, `no worker ran: ${run.error ?? result.stderr}`)
    assert.equal(subtask.deliverables?.[0]?.path, 'reports/summary.md', 'fixture did not exercise a declared deliverable')
    if (expectFailure) {
      // Negative control: a short reply must not be waived; the run fails after
      // bounded retries instead of being reported as a successful delivery.
      assert.notEqual(run.status, 'completed', 'a short reply was incorrectly accepted')
      assert.equal(subtask.deliverableCheck?.failed, 1, 'missing text file was not enforced')
      assert.equal(subtask.deliverableCheck?.waived, 0, 'short reply was incorrectly waived')
      return
    }
    assert.equal(result.code, 0, `exit ${result.code}: ${result.stderr}`)
    assert.equal(run.status, 'completed', run.error ?? 'report-only delivery was not accepted')
    assert.equal(subtask.deliverableCheck?.waived, 1, `expected one waived text deliverable, got ${JSON.stringify(subtask.deliverableCheck)}`)
    assert.equal(subtask.deliverableCheck.failed, 0, 'failed deliverables remained')
    assert.equal(subtask.attempts, 1, `must not retry a report-only answer; attempts=${subtask.attempts}`)
  })
}

async function evaluateAuthBlocked() {
  return withWorkspace(async ({ cwd }) => {
    const rejection = `"${process.execPath}" -e "console.error('401 Unauthorized');process.exit(1)"`
    const { classifyWorkerFailure, preflightWorker } = await import('../lib/worker-preflight.js')
    const verdict = await preflightWorker({
      preset: {
        name: 'eval-reject', command: rejection, args: [], stdin: true,
        shell: true, shellOnWindows: true, appendStdinArg: false,
        parse: () => ({ text: '', usage: null, isError: true }),
      },
      cwd,
    })
    assert.equal(classifyWorkerFailure('401 Unauthorized').kind, 'auth')
    assert.equal(verdict.ok, false)
    assert.equal(verdict.kind, 'auth')
    assert.match(verdict.hint, /doctor|登录/u)
    // The MCP handler test separately proves a blocked verdict creates no run;
    // this evaluation uses the real child process and classifier, not a mock.
  })
}

export const CASES = [
  ['quick', evaluateQuick],
  ['multi', evaluateMulti],
  ['deliverable-report-only', evaluateDeliverable],
  ['deliverable-short-rejected', () => evaluateDeliverable({ expectFailure: true })],
  ['auth-classification', evaluateAuthBlocked],
]

async function main() {
  const json = process.argv.includes('--json')
  const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7)
  const selected = only ? CASES.filter(([name]) => name === only) : CASES
  if (selected.length === 0) throw new Error(`unknown case ${only}`)
  const started = Date.now()
  const results = []
  for (const [name, evaluate] of selected) {
    const caseStarted = Date.now()
    try {
      await evaluate()
      results.push({ name, ok: true, ms: Date.now() - caseStarted })
      if (!json) process.stdout.write(`PASS ${name} (${Date.now() - caseStarted}ms)\n`)
    } catch (error) {
      results.push({ name, ok: false, ms: Date.now() - caseStarted, error: error.message })
      if (!json) process.stdout.write(`FAIL ${name}\n  ${error.message}\n`)
    }
  }
  const passed = results.filter(item => item.ok).length
  const summary = {
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Date.now() - started,
    results,
  }
  if (json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  else process.stdout.write(`\n${passed}/${results.length} 场景通过，${summary.durationMs}ms\n`)
  if (summary.failed > 0) process.exitCode = 1
}

/** Follow the real path so a symlinked copy still counts as the entry point. */
function isEntryPoint() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  }
}

if (isEntryPoint()) {
  main().catch(error => {
    process.stderr.write(`${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
