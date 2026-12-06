import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(root, 'scripts', 'eval-first-run.mjs')

function runEval(args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, '--json', ...args], {
      cwd: root,
      env: { ...process.env, TEAMLEAD_EVAL_TMP: process.env.TEMP },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`eval timed out\n${stderr}`))
    }, 180_000)
    child.on('error', reject)
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

test('first-run evaluation reports five passing scenarios and is repeatable', async () => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await runEval()
    assert.equal(result.code, 0, result.stderr || result.stdout)
    const report = JSON.parse(result.stdout)
    assert.equal(report.total, 5)
    assert.equal(report.passed, 5)
    assert.equal(report.failed, 0)
    assert.deepEqual(report.results.map(item => item.name), [
      'quick', 'multi', 'deliverable-report-only', 'deliverable-short-rejected', 'auth-classification',
    ])
    assert.ok(report.results.every(item => item.ok))
  }
})

test('a failing assertion is not swallowed by workspace cleanup (finally regression)', async () => {
  const { withWorkspace } = await import('../scripts/eval-first-run.mjs')
  await assert.rejects(
    withWorkspace(async () => { throw new Error('sentinel assertion failure') }),
    /sentinel assertion failure/u,
  )
})

test('the negative control really rejects a short report instead of waiving it', async () => {
  const result = await runEval(['--only=deliverable-short-rejected'])
  assert.equal(result.code, 0, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.equal(report.passed, 1)
  assert.equal(report.results[0].name, 'deliverable-short-rejected')
})
