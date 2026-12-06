#!/usr/bin/env node
/**
 * Real-backend first-run acceptance. Never uses the fake agent fixture.
 *
 *   node scripts/acceptance-real-prompt.mjs --backend opencode
 *   node scripts/acceptance-real-prompt.mjs --backend codex --timeout 1200
 *
 * Requires a working named backend and model quota. Artifacts and the run JSON
 * are kept for inspection; this is intentionally not part of `npm test`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = path.join(root, 'bin', 'teamlead.js')
const PROMPT = '请在当前目录完成一个小型内容交付：1）创建 notes/observations.md，列出三条关于远程办公的可执行观察；2）创建 summary.md，用不超过150字总结这些观察；3）最后检查两个文件确实存在且内容非空。不要修改其他文件，不要访问网络。'

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('用法：node scripts/acceptance-real-prompt.mjs [--backend opencode|codex] [--timeout 1200] [--planner-timeout 240] [--planner-idle-timeout 90] [--dir 证据目录] [--keep]')
  process.exit(0)
}

const backend = arg('--backend', process.env.TEAMLEAD_REAL_BACKEND ?? 'opencode')
const timeoutSeconds = Number(arg('--timeout', '1200'))
const plannerTimeout = Number(arg('--planner-timeout', '240'))
const plannerIdleTimeout = Number(arg('--planner-idle-timeout', '90'))
const keep = process.argv.includes('--keep') || process.env.TEAMLEAD_ACCEPTANCE_KEEP === '1'
const base = arg('--dir', null)
  ? path.resolve(arg('--dir', null))
  : await mkdtemp(path.join(process.env.TEAMLEAD_EVAL_TMP ?? process.env.TEMP ?? process.env.TMP ?? root, 'teamlead-real-acceptance-'))
const cwd = path.join(base, 'workspace')
const stateDir = path.join(base, 'state')
await mkdir(cwd, { recursive: true })

const startedAt = Date.now()
const child = spawn(process.execPath, [
  bin, 'run', PROMPT,
  '--backend', backend,
  '--cwd', cwd,
  '--state-dir', stateDir,
  '--wait', String(timeoutSeconds),
  '--planner-timeout', String(plannerTimeout),
  '--planner-idle-timeout', String(plannerIdleTimeout),
  '--json',
], { cwd, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

let stdout = ''
let stderr = ''
child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
child.stderr.on('data', chunk => {
  const text = chunk.toString('utf8')
  stderr += text
  process.stderr.write(text)
})
const timer = setTimeout(() => child.kill('SIGKILL'), timeoutSeconds * 1000 + 30_000)
const exit = await new Promise(resolve => child.on('close', code => resolve(code))).finally(() => clearTimeout(timer))
const durationMs = Date.now() - startedAt
await writeFile(path.join(base, 'cli-stdout.json'), stdout, 'utf8')
await writeFile(path.join(base, 'cli-stderr.log'), stderr, 'utf8')

let run
try {
  run = JSON.parse(stdout)
} catch {
  console.error(stdout.slice(-4000))
  throw new Error(`CLI did not return a JSON run (exit ${exit}); evidence: ${base}`)
}
await writeFile(path.join(base, 'run.json'), JSON.stringify(run, null, 2), 'utf8')

assert.equal(exit, 0, `CLI exit ${exit}; run error: ${run.error ?? ''}`)
assert.equal(run.status, 'completed', run.error ?? 'run did not complete')
assert.ok(run.subtasks.length >= 2, `expected a real multi-step plan, got ${run.subtasks.length}`)
for (const subtask of run.subtasks) {
  assert.ok(['completed', 'verified'].includes(subtask.status), `${subtask.key}: ${subtask.status} ${subtask.error ?? ''}`)
  assert.equal(subtask.attempts, 1, `subtask ${subtask.key} needed ${subtask.attempts} attempts`)
  assert.equal(typeof subtask.result, 'string')
  assert.ok(subtask.result.trim().length > 0, `subtask ${subtask.key} has no result`)
}

const observations = await readFile(path.join(cwd, 'notes', 'observations.md'), 'utf8')
const summary = await readFile(path.join(cwd, 'summary.md'), 'utf8')
assert.ok(observations.trim().length >= 100, 'observations.md is empty or too short')
assert.ok(summary.trim().length > 0, 'summary.md is empty')
assert.ok(summary.replace(/\s/gu, '').length <= 150, `summary is ${summary.replace(/\s/gu, '').length} non-whitespace chars`)

// explainStatus is the same terminal guidance used by CLI/MCP/host reads.
const { explainStatus } = await import(pathToFileURL(path.join(root, 'lib', 'orchestrator.js')).href)
const explanation = explainStatus(run, { answerChannel: 'standalone' })
assert.deepEqual(explanation.blockers, [], `terminal blockers leaked: ${JSON.stringify(explanation.blockers)}`)
assert.ok(explanation.nextSteps.every(text => !text.includes('superagent_answer')), 'standalone CLI points at a nonexistent answer tool')
assert.ok(!explanation.nextSteps.some(text => /Waiting for an answer|Planner needs input/u.test(text)), 'terminal run still asks for input')

const plannerAttempts = run.steps?.planner?.attempts ?? []
const first = plannerAttempts[0] ?? null
assert.ok(first, 'no planner attempt was recorded')
assert.equal(first.outcome, 'planned', `first planner attempt did not succeed: ${first.error ?? first.outcome}`)
assert.ok((first.ms ?? Number.POSITIVE_INFINITY) <= plannerTimeout * 1000, 'first planner attempt exceeded its configured budget')
const observationItems = observations.match(/^\s*(?:[-*+]|\d+[.、)])\s+\S+/gmu) ?? []
assert.ok(observationItems.length >= 3, `expected at least three observations, found ${observationItems.length}`)
const verification = run.subtasks.find(subtask => /校验|检查|verify|check/iu.test(subtask.title))
assert.ok(verification, 'plan has no explicit final verification subtask')
assert.match(verification.result, /(?:均存在|存在且内容非空|非空|exists|verified|pass)/iu, 'verification result lacks explicit evidence')
assert.match(verification.result, /notes[\\/]observations\.md/iu, 'verification did not name observations.md')
assert.match(verification.result, /summary\.md/iu, 'verification did not name summary.md')
const report = {
  ok: true,
  backend,
  runId: run.id,
  status: run.status,
  durationMs,
  activeMs: run.activeMs ?? null,
  subtasks: run.subtasks.length,
  plannerAttempts: plannerAttempts.map(item => ({
    attempt: item.attempt,
    outcome: item.outcome,
    ms: item.ms,
    error: item.error ?? null,
    lastProgress: item.lastProgress ?? null,
  })),
  firstPlanAttempt: first,
  artifacts: {
    observationsBytes: Buffer.byteLength(observations),
    summaryBytes: Buffer.byteLength(summary),
    summaryNonWhitespaceChars: summary.replace(/\s/gu, '').length,
  },
  blockers: explanation.blockers,
  nextSteps: explanation.nextSteps,
  evidenceDir: base,
}
await writeFile(path.join(base, 'acceptance.json'), JSON.stringify(report, null, 2), 'utf8')
console.log(JSON.stringify(report, null, 2))
if (!keep && arg('--dir', null) === null) {
  console.log(`证据保留在：${base}`)
}
