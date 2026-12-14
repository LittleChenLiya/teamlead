/**
 * Generate one real run JSON through the real orchestrator, using the fake
 * agent CLI and a real git checkout so worktree isolation / merges happen.
 *
 * Exploration fixture: it writes only into a temp directory, never into this
 * repository.
 *
 *   node explore/gen-run.mjs [out.json]
 *
 * Then: node scripts/replay-run.mjs <out.json> --check
 */
import { execFileSync } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const outFile = process.argv[2] ?? path.join(here, 'sample-run.json')
const { createStandaloneRuntime } = await import(path.join(repo, 'lib/standalone.js'))
const { parseClaudeJson } = await import(path.join(repo, 'lib/agent-cli.js'))
const { resolveConfig } = await import(path.join(repo, 'lib/index.js'))

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tl-timeline-'))
const work = path.join(root, 'work')
const state = path.join(root, 'state')
const fakeState = path.join(root, 'fake')
await fsp.mkdir(work, { recursive: true })
await fsp.mkdir(fakeState, { recursive: true })
execFileSync('git', ['init', '-q'], { cwd: work })
await fsp.writeFile(path.join(work, 'README.md'), '# sample project\n', 'utf8')
execFileSync('git', ['add', '-A'], { cwd: work })
execFileSync('git', ['-c', 'user.name=sample', '-c', 'user.email=sample@localhost', 'commit', '-q', '-m', 'init'], { cwd: work })

const preset = {
  name: 'fake-timeline',
  command: process.execPath,
  args: [path.join(here, 'fake-agent-timeline.mjs')],
  stdin: true,
  shellOnWindows: false,
  parse: parseClaudeJson,
}

const runtime = await createStandaloneRuntime({
  config: resolveConfig({}),
  stateDir: state,
  cwd: work,
  preset,
  env: { FAKE_STATE: fakeState, FAKE_DELAY_MS: '450' },
}).init()

const started = await runtime.start('验证 run 文件能否重放出完整时间线')
const finished = await runtime.status(started.id, 180)
console.log(`run ${started.id}: ${finished.status}${finished.error ? ` (${finished.error})` : ''}`)
await fsp.copyFile(path.join(state, 'runs', `${started.id}.json`), outFile)
console.log(`run json: ${outFile}`)
console.log(`scratch root: ${root}`)
