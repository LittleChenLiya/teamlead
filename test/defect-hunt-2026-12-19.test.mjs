/**
 * 本轮巡检（2026-12-19）的四条复现用例。
 *
 * 这些用例描述的是「应该有」的行为，在当前 main 上都是红的；它们不进 PR，
 * 只用来把缺陷固定成可重复的断言。每条用例顶部写了对应的缺陷编号。
 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { renderRunText } from '../lib/mcp-server.js'
import { createWorkspaceManager } from '../lib/workspace.js'
import { killTree } from './helpers/kill-tree.mjs'
import { removeTree } from './helpers/remove-tree.mjs'

const execFileAsync = promisify(execFile)
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(packageRoot, 'bin', 'teamlead.js')

const tempDirs = new Set()
test.after(async () => {
  const dirs = [...tempDirs]
  tempDirs.clear()
  await Promise.all(dirs.map(dir => removeTree(dir).catch(() => {})))
})

async function tempDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.add(dir)
  return dir
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  })
  return stdout
}

async function makeRepo() {
  const dir = await tempDir('dsh-patrol-')
  await git(dir, ['init', '-b', 'main'])
  await git(dir, ['config', 'core.autocrlf', 'false'])
  await fsp.writeFile(path.join(dir, 'notes.txt'), 'line one\n', 'utf8')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-m', 'init'])
  return dir
}

// D1：合并守卫只认 id_rsa，不认 guard.js 同样当成私钥的 id_ed25519 / id_ecdsa / id_dsa。
// 同一把 worker 提交的私钥，`id_rsa` 被拒绝合并，`id_ed25519`（ssh-keygen 默认名）却被合进主树。
test('a worker commit holding id_ed25519 is refused instead of merged', async () => {
  const repo = await makeRepo()
  const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve() })
  const workers = []
  for (const [index, name] of [[1, 'id_rsa'], [2, 'id_ed25519']]) {
    const work = await manager.prepare({ runId: `run-secret-${index}`, index })
    await fsp.writeFile(path.join(work.dir, name), 'PRIVATE MATERIAL\n', 'utf8')
    await fsp.writeFile(path.join(work.dir, `report-${index}.txt`), 'report\n', 'utf8')
    await git(work.dir, ['add', '-A'])
    await git(work.dir, ['commit', '-m', `worker commit ${name}`])
    workers.push({ index, dir: work.dir, branch: work.branch, artifacts: [`report-${index}.txt`] })
  }

  const outcomes = await manager.mergeAll(workers)
  assert.equal(outcomes[0].status, 'blocked-credentials', outcomes[0].detail)
  assert.equal(outcomes[1].status, 'blocked-credentials',
    `id_ed25519 是 SSH 私钥的默认文件名，guard.js 也把它当凭据，但合并守卫返回了 ${outcomes[1].status}`)
  assert.equal((await git(repo, ['ls-files', '--', 'id_ed25519'])).trim(), '',
    'id_ed25519 被合进了主 checkout')
})

// D1 的第二个入口：计划把 id_ed25519 声明成产物时，harvest 会把它 force-add 进分支。
// id_rsa 在同一段代码里被明确拒绝，说明差别只来自 SECRET_BASENAMES 少列了这几种文件名。
test('a declared id_ed25519 artifact is not force-added by harvest', async () => {
  const repo = await makeRepo()
  const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve() })
  const committed = {}
  for (const [index, name] of [[1, 'id_rsa'], [2, 'id_ed25519']]) {
    const work = await manager.prepare({ runId: `run-harvest-${index}`, index })
    await fsp.writeFile(path.join(work.dir, name), 'PRIVATE MATERIAL\n', 'utf8')
    await fsp.writeFile(path.join(work.dir, 'report.txt'), 'report\n', 'utf8')
    await manager.harvest({ dir: work.dir, branch: work.branch, index, artifacts: [name, 'report.txt'] })
    committed[name] = (await git(work.dir, ['ls-files', '--', name])).trim()
  }
  assert.equal(committed.id_rsa, '', 'id_rsa 不应该被 force-add')
  assert.equal(committed.id_ed25519, '', 'id_ed25519 被 force-add 进了分支，等于把私钥写进了 git 对象')
})

// D2：POSIX 上 killTree 只给 shell 发 SIGTERM，自定义 --agent-command 的真实进程活了下来。
// cancel 之后子 agent 仍在跑、仍在写盘，状态却已经是 cancelled。
test('cancel stops the agent process, not only the shell wrapper', { skip: process.platform === 'win32' }, async () => {
  const work = await tempDir('dsh-patrol-cancel-')
  await fsp.writeFile(path.join(work, 'notes.txt'), 'line one\n', 'utf8')
  await git(work, ['init', '-b', 'main'])
  await git(work, ['config', 'core.autocrlf', 'false'])
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-m', 'init'])

  const workerScript = path.join(work, 'slow-agent.mjs')
  await fsp.writeFile(workerScript, [
    "import fsp from 'node:fs/promises'",
    'const beat = process.argv[2]',
    'for (;;) {',
    '  await fsp.appendFile(beat, `${process.pid} ${Date.now()}\\n`).catch(() => {})',
    '  await new Promise(resolve => setTimeout(resolve, 100))',
    '}',
    '',
  ].join('\n'), 'utf8')
  const beat = path.join(work, 'beat.txt')
  const stateDir = path.join(work, 'state')

  const child = spawn(process.execPath, [
    cli, 'run', '慢任务', '--agent-command', `${process.execPath} ${workerScript} ${beat}`,
    '--state-dir', stateDir, '--cwd', work, '--no-preflight', '--wait', '5',
  ], { stdio: 'ignore', env: { ...process.env, TEAMLEAD_NO_TIPS: '1' } })

  const lines = async () => (await fsp.readFile(beat, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length
  const runIdOf = async () => {
    const names = await fsp.readdir(path.join(stateDir, 'runs')).catch(() => [])
    const name = names.find(entry => entry.endsWith('.json'))
    return name ? name.slice(0, -'.json'.length) : null
  }

  try {
    const deadline = Date.now() + 30_000
    let runId = null
    while (Date.now() < deadline && (!runId || await lines() < 3)) {
      await new Promise(resolve => setTimeout(resolve, 200))
      runId = runId ?? await runIdOf()
    }
    assert.ok(runId, '这次 run 没有落盘，用例无法继续')
    assert.ok(await lines() >= 3, '假 agent 没有开始写心跳文件')

    await execFileAsync(process.execPath, [cli, 'cancel', runId, '--state-dir', stateDir], {
      cwd: work,
      env: { ...process.env, TEAMLEAD_NO_TIPS: '1' },
    })

    // 给 cancel 一点时间落地，再观察心跳是否还在长。
    await new Promise(resolve => setTimeout(resolve, 1000))
    const afterCancel = await lines()
    await new Promise(resolve => setTimeout(resolve, 2000))
    const later = await lines()
    assert.equal(later, afterCancel,
      `cancel 之后 worker 进程还在写盘（${afterCancel} → ${later} 行）：shell 被杀掉，真正的 agent 进程成了孤儿`)
  } finally {
    await killTree(child).catch(() => {})
    // 缺陷本身会让 agent 进程活下来，收尾时按心跳文件里记的 pid 显式杀掉，
    // 免得这条用例在 CI 上留一个常驻进程。
    const last = (await fsp.readFile(beat, 'utf8').catch(() => '')).trim().split('\n').pop() ?? ''
    const pid = Number(last.split(' ')[0])
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已经退出 */ }
    }
  }
})

// D3：`run --cwd <不存在的目录>` 没有校验。resume 有 run-cwd-missing，run 没有；
// 结果是先写 run 记录、静默跑两次注定失败的规划，再报「规划没通过」。
test('run refuses a --cwd that does not exist before spending a planner attempt', async () => {
  const work = await tempDir('dsh-patrol-cwd-')
  const stateDir = path.join(work, 'state')
  const missing = path.join(work, 'no-such-dir')

  const result = await execFileAsync(process.execPath, [
    cli, 'run', '写一句话', '--cwd', missing, '--state-dir', stateDir, '--no-preflight',
    '--agent-command', `${process.execPath} ${path.join(packageRoot, 'test', 'fixtures', 'fake-agent-cli.mjs')}`,
    '--wait', '30',
  ], { env: { ...process.env, TEAMLEAD_NO_TIPS: '1' } }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    error => ({ code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }),
  )

  const names = await fsp.readdir(path.join(stateDir, 'runs')).catch(() => [])
  assert.deepEqual(names, [], '工作目录不存在时不应该创建 run 记录')
  assert.equal(result.code, 2, `期望退出码 2（参数错误），实际 ${result.code}；stderr：${result.stderr.trim()}`)
  assert.match(result.stderr, /目录/, `错误提示没有点明目录问题：${result.stderr.trim()}`)
})

// D4：MCP 的文本状态把对象型错误直接插值，人和模型看到的是 [object Object]。
test('renderRunText keeps an object error readable instead of [object Object]', () => {
  const text = renderRunText({
    id: 'r1',
    status: 'failed',
    goal: 'g',
    error: { message: '网关没有响应' },
    subtasks: [{ index: 1, title: 't', status: 'failed', error: { code: 'E1', message: '子任务失败原因' } }],
  })
  assert.doesNotMatch(text, /\[object Object\]/u, text)
  assert.match(text, /网关没有响应/u, text)
  assert.match(text, /子任务失败原因/u, text)
})
