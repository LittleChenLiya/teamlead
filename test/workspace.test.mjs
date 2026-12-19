/**
 * Workspace isolation tests.
 *
 * These run real git against throwaway repositories instead of mocking it: the
 * feature's whole value is that git owns the merge, so a fake would test the
 * mock rather than the behaviour. Nothing is written outside `os.tmpdir()`.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { createWorkspaceManager, describeWorkspace } from '../lib/workspace.js'
import { removeTree } from './helpers/remove-tree.mjs'

const execFileAsync = promisify(execFile)

/**
 * Every throwaway directory this file creates, removed once the file finishes.
 *
 * The fixtures are real repositories with real worktrees, so they are the
 * largest thing the suite writes; without this the checkout accumulated tens of
 * megabytes under the system temp directory after every run.
 */
const tempDirs = new Set()
test.after(async () => {
  const dirs = [...tempDirs]
  tempDirs.clear()
  await Promise.all(dirs.map(dir => removeTree(dir).catch(() => {})))
})

/** `mkdtemp` with the cleanup above already attached. */
async function tempDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.add(dir)
  return dir
}

/** Run git in `cwd`, failing the test on a non-zero exit. */
async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  })
  return stdout
}

/** A committed repository with one tracked file. */
async function makeRepo(files = { 'notes.txt': 'line one\nline two\n' }) {
  const dir = await tempDir('dsh-ws-')
  await git(dir, ['init', '-b', 'main'])
  // A machine-wide `core.autocrlf=true` would rewrite every checked-out file to
  // CRLF, so content assertions would test the runner's git config, not the
  // feature. Pin the setting for the fixture repository only.
  await git(dir, ['config', 'core.autocrlf', 'false'])
  for (const [name, body] of Object.entries(files)) {
    await fsp.writeFile(path.join(dir, name), body, 'utf8')
  }
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-m', 'initial'])
  return dir
}

/** Compare paths the way Windows does: git reports forward slashes and its own casing. */
function normalize(value) {
  return String(value).replace(/\\/g, '/').toLowerCase()
}

/** A manager with the plugin's layout: checkouts inside the repository, where the host sandbox can write. */
function managerFor(baseDir) {
  return createWorkspaceManager({ baseDir, sleep: () => Promise.resolve() })
}

test('a directory that is not a git repository is reported instead of isolated', async () => {
  const dir = await tempDir('dsh-ws-plain-')
  const manager = managerFor(dir)
  const verdict = await manager.probe()
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /not a git working tree/)
  const prepared = await manager.prepare({ runId: 'run-plain', index: 1 })
  assert.equal(prepared.ok, false)
  assert.equal(prepared.dir, null)
  assert.match(prepared.reason, /not a git working tree/)
})

test('two workers get separate checkouts and cannot see each other edits', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const one = await manager.prepare({ runId: 'run-a', index: 1 })
  const two = await manager.prepare({ runId: 'run-a', index: 2 })

  assert.equal(one.ok, true, one.reason)
  assert.equal(two.ok, true, two.reason)
  assert.notEqual(one.dir, two.dir)
  assert.notEqual(one.branch, two.branch)

  await fsp.writeFile(path.join(one.dir, 'notes.txt'), 'worker one\n', 'utf8')
  assert.equal(await fsp.readFile(path.join(two.dir, 'notes.txt'), 'utf8'), 'line one\nline two\n')
  assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'line one\nline two\n')
  // The branch exists as its own ref, not on the main checkout.
  assert.match(await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), /main/)
})

test('checkouts live inside the repository, the host sandbox writable boundary', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-pool', index: 1 })
  assert.equal(work.ok, true, work.reason)
  const relative = path.relative(repo, work.dir)
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), `${work.dir} is outside ${repo}`)
  assert.equal(normalize(manager.root), normalize(path.join(repo, '.superagent', 'worktrees')))
  // The pool ignores itself, so a waiting merge does not see a dirty checkout.
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '')
})

test('a repository outside the sandbox boundary gets a pool inside the boundary', async () => {
  const repo = await makeRepo()
  const boundary = await tempDir('dsh-boundary-')
  const manager = createWorkspaceManager({ baseDir: repo, boundary, sleep: () => Promise.resolve() })
  const work = await manager.prepare({ runId: 'run-out', index: 1 })
  assert.equal(work.ok, true, work.reason)
  // The host only lets the worker write inside the session directory, so the
  // checkout must live there even though its repository does not.
  assert.ok(normalize(work.dir).startsWith(`${normalize(boundary)}/`), `${work.dir} is outside ${boundary}`)
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '')
})

test('a linked worktree pool cannot redirect writes outside the sandbox', async () => {
  const repo = await makeRepo()
  const outside = await tempDir('dsh-ws-outside-')
  const link = path.join(repo, 'linked-pool')
  await fsp.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  const manager = createWorkspaceManager({ root: 'linked-pool', baseDir: repo, sleep: () => Promise.resolve() })

  const verdict = await manager.probe()
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /symbolic link|outside the sandbox boundary/)
  assert.deepEqual(await fsp.readdir(outside), [], 'probing must not write through the link')
  const work = await manager.prepare({ runId: 'run-link', index: 1 })
  assert.equal(work.ok, false)
  assert.deepEqual(await fsp.readdir(outside), [])
})

test('a linked worker directory cannot redirect a checkout outside the sandbox', async () => {
  const repo = await makeRepo()
  const outside = await tempDir('dsh-worker-outside-')
  const manager = managerFor(repo)
  assert.equal((await manager.probe()).ok, true)
  await fsp.symlink(outside, path.join(manager.root, 'run-deep'), process.platform === 'win32' ? 'junction' : 'dir')

  const work = await manager.prepare({ runId: 'run-deep', index: 1 })
  assert.equal(work.ok, false)
  assert.match(work.reason, /symbolic link|outside the sandbox boundary/)
  assert.deepEqual(await fsp.readdir(outside), [], 'no checkout may be created through the linked worker directory')
})

test('a resume keeps a checkout recorded under the previous pool location', async () => {
  const repo = await makeRepo()
  const legacyRoot = path.join(repo, '.old-worktrees')
  const legacy = await createWorkspaceManager({ root: legacyRoot, baseDir: repo, sleep: () => Promise.resolve() })
    .prepare({ runId: 'run-old', index: 1 })
  assert.equal(legacy.ok, true, legacy.reason)
  const resumed = await managerFor(repo).prepare({ runId: 'run-old', index: 1 })
  assert.equal(resumed.ok, true, resumed.reason)
  assert.equal(resumed.reused, true)
  assert.equal(normalize(await fsp.realpath(resumed.dir)), normalize(await fsp.realpath(legacy.dir)))
})

test('preparing the same worker twice reuses its checkout instead of failing', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const first = await manager.prepare({ runId: 'run-b', index: 1 })
  await fsp.writeFile(path.join(first.dir, 'notes.txt'), 'kept\n', 'utf8')
  const again = await manager.prepare({ runId: 'run-b', index: 1 })
  assert.equal(again.ok, true, again.reason)
  assert.equal(again.reused, true)
  assert.equal(normalize(await fsp.realpath(again.dir)), normalize(await fsp.realpath(first.dir)))
  assert.equal(await fsp.readFile(path.join(again.dir, 'notes.txt'), 'utf8'), 'kept\n')
})

test('a clean worker branch merges back into the main checkout', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-c', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker one\n', 'utf8')
  await fsp.writeFile(path.join(work.dir, 'added.txt'), 'new file\n', 'utf8')

  const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index: 1, title: 'A' })
  assert.equal(harvested.status, 'committed')
  assert.deepEqual(harvested.files.sort(), ['added.txt', 'notes.txt'])

  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'merged')
  assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'worker one\n')
  assert.equal(await fsp.readFile(path.join(repo, 'added.txt'), 'utf8'), 'new file\n')
  // The merged checkout is removed so a finished run leaves no debris.
  const worktrees = await git(repo, ['worktree', 'list', '--porcelain'])
  assert.equal(normalize(worktrees).includes(normalize(path.resolve(work.dir))), false)
})

test('a worker that changed nothing is reported and its checkout is dropped', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-d', index: 1 })
  const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })
  assert.equal(harvested.status, 'no-changes')
  assert.deepEqual(harvested.files, [])
})

test('a declared artifact under an ignored directory is committed and merged instead of dropped', async () => {
  // The defect: `dist/` is ignored, so the worker's file never appears in
  // `git status`, the checkout looks empty, and releasing it deleted the only
  // copy. The declaration is what makes the file visible here.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-ignored', index: 1 })
  const body = 'x'.repeat(87)
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), body, 'utf8')

  // The starting point of the bug: git genuinely reports nothing.
  assert.equal((await git(work.dir, ['status', '--porcelain'])).trim(), '')

  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['dist/out.txt'],
  })
  assert.equal(harvested.status, 'committed', harvested.detail)
  assert.deepEqual(harvested.files, ['dist/out.txt'])
  assert.deepEqual(harvested.declared, ['dist/out.txt'])
  assert.match(harvested.detail, /--force/)
  // The declaration is what turns the ignored path into a tracked file.
  assert.equal((await git(work.dir, ['ls-files', '--', 'dist/out.txt'])).trim(), 'dist/out.txt')

  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/out.txt'],
  }])
  assert.equal(outcomes[0].status, 'merged')
  assert.equal((await fsp.stat(path.join(repo, 'dist', 'out.txt'))).size, 87)
  assert.equal(await fsp.readFile(path.join(repo, 'dist', 'out.txt'), 'utf8'), body)
  assert.equal((await git(repo, ['ls-files', '--', 'dist/out.txt'])).trim(), 'dist/out.txt')
})

test('a binary declared artifact keeps its bytes and its blob hash across the merge', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'build/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-binary', index: 1 })
  const bytes = Buffer.from([0x00, 0x01, 0x02, 0x0a, 0x0d, 0xff, 0xfe, 0x80, 0x00, 0x7f])
  await fsp.mkdir(path.join(work.dir, 'build'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'build', 'blob.bin'), bytes)

  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    // The plan declares the kind; harvest only needs the path.
    artifacts: [{ path: 'build/blob.bin', kind: 'binary' }],
  })
  assert.equal(harvested.status, 'committed', harvested.detail)
  const branchHash = (await git(work.dir, ['rev-parse', `${work.branch}:build/blob.bin`])).trim()

  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: [{ path: 'build/blob.bin', kind: 'binary' }],
  }])
  assert.equal(outcomes[0].status, 'merged')
  const merged = await fsp.readFile(path.join(repo, 'build', 'blob.bin'))
  assert.deepEqual(merged, bytes)
  assert.equal((await git(repo, ['hash-object', '--', 'build/blob.bin'])).trim(), branchHash)
})

test('two worktrees writing the same ignored path conflict instead of overwriting', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const one = await manager.prepare({ runId: 'run-same', index: 1 })
  const two = await manager.prepare({ runId: 'run-same', index: 2 })
  for (const [work, index, body] of [[one, 1, 'first side\n'], [two, 2, 'second side\n']]) {
    await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
    await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), body, 'utf8')
    const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index, artifacts: ['dist/out.txt'] })
    assert.equal(harvested.status, 'committed', harvested.detail)
  }

  const outcomes = await manager.mergeAll([
    { index: 1, dir: one.dir, branch: one.branch, artifacts: ['dist/out.txt'] },
    { index: 2, dir: two.dir, branch: two.branch, artifacts: ['dist/out.txt'] },
  ])
  assert.equal(outcomes[0].status, 'merged')
  assert.equal(outcomes[1].status, 'conflict')
  assert.deepEqual(outcomes[1].files, ['dist/out.txt'])
  // The main checkout holds the side that merged first, and nothing half-merged.
  assert.equal(await fsp.readFile(path.join(repo, 'dist', 'out.txt'), 'utf8'), 'first side\n')
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '')
  // The losing side survives as a branch plus its checkout.
  assert.equal(normalize(outcomes[1].dir), normalize(two.dir))
  assert.match(await git(repo, ['branch', '--list', two.branch]), /superagent\/run-same-w2$/m)
  assert.equal(await fsp.readFile(path.join(two.dir, 'dist', 'out.txt'), 'utf8'), 'second side\n')
})

test('a branch with no commit keeps a declared artifact instead of releasing it', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-keep', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'kept\n', 'utf8')

  // Nothing was committed, so the branch equals HEAD; the file lives only in
  // the checkout and deleting the checkout would delete the deliverable. The
  // reason is what HEAD tracks, not an unverified claim about the branch.
  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/out.txt'],
  }])
  assert.equal(outcomes[0].status, 'kept-artifacts')
  assert.deepEqual(outcomes[0].files, ['dist/out.txt'])
  assert.match(outcomes[0].detail, /already merged into HEAD/)
  assert.equal(normalize(outcomes[0].dir), normalize(work.dir))
  assert.equal(await fsp.readFile(path.join(work.dir, 'dist', 'out.txt'), 'utf8'), 'kept\n')
  // Nothing reached the main checkout, which is exactly what the row says.
  await assert.rejects(fsp.stat(path.join(repo, 'dist', 'out.txt')))
})

test('a branch with no commit and an already tracked artifact is released, not kept', async () => {
  // The declaration names a file HEAD already carries, so releasing the
  // checkout loses nothing. Calling this kept-artifacts would report a phantom
  // partial run for a worker that wrote nothing.
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-tracked-keep', index: 1 })
  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['notes.txt'],
  }])
  assert.equal(outcomes[0].status, 'no-changes')
  assert.equal(outcomes[0].dir, null)
  const worktrees = await git(repo, ['worktree', 'list', '--porcelain'])
  assert.equal(normalize(worktrees).includes(normalize(path.resolve(work.dir))), false)
})

test('a branch with no commit and no declared artifact is recorded as no-changes', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-empty', index: 1 })
  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'no-changes')
  assert.equal(outcomes[0].dir, null)
  // An empty checkout is debris, so it is dropped exactly as before.
  const worktrees = await git(repo, ['worktree', 'list', '--porcelain'])
  assert.equal(normalize(worktrees).includes(normalize(path.resolve(work.dir))), false)
})

test('a declared file that is already tracked and unchanged is no-changes, not a failure', async () => {
  // A worker can declare a file that already ships in the repository and then
  // write nothing. Counting the declaration as a change would make the commit
  // fail ("nothing to commit") and keep a worktree for a no-op.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-same-bytes', index: 1 })
  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['notes.txt'],
  })
  assert.equal(harvested.status, 'no-changes')
  assert.deepEqual(harvested.files, [])
  assert.equal(harvested.declaredPresent, 0)
})

test('a conflicting edit is exposed with its files and the main checkout is restored', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-e', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'line one worker\nline two\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })

  // A human (or another process) edits the same line in the main checkout.
  await fsp.writeFile(path.join(repo, 'notes.txt'), 'line one main\nline two\n', 'utf8')
  await git(repo, ['commit', '-am', 'main edit'])
  const before = await git(repo, ['rev-parse', 'HEAD'])

  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'conflict')
  assert.deepEqual(outcomes[0].files, ['notes.txt'])
  // Nothing was merged and nothing was left half-merged.
  assert.equal((await git(repo, ['rev-parse', 'HEAD'])).trim(), before.trim())
  assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'line one main\nline two\n')
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '')
  // The worker's side survives: its branch and checkout are still there.
  assert.match(await git(repo, ['branch', '--list', work.branch]), new RegExp(`\\b${work.branch}$`, 'm'))
  assert.equal(await fsp.readFile(path.join(work.dir, 'notes.txt'), 'utf8'), 'line one worker\nline two\n')
})

test('an unrelated uncommitted file does not block a clean merge', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-f', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })

  await fsp.writeFile(path.join(repo, 'uncommitted.txt'), 'local\n', 'utf8')
  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'merged')
  assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'worker\n')
  // The unrelated local file is exactly as the user left it.
  assert.equal(await fsp.readFile(path.join(repo, 'uncommitted.txt'), 'utf8'), 'local\n')
})

test('an uncommitted edit inside a worker output holds that branch', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-g', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })

  // The user is editing the same file the branch changes; merging would mix
  // their bytes with the worker's, so this branch stays unmerged.
  await fsp.writeFile(path.join(repo, 'notes.txt'), 'local edit\n', 'utf8')
  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'skipped')
  assert.deepEqual(outcomes[0].files, ['notes.txt'])
  assert.match(outcomes[0].detail, /local \(or ignored\) files in notes\.txt/)
  // `git stash push -u` skips ignored files, so the printed remedy names --all.
  assert.match(outcomes[0].detail, /git stash push -u --all/)
  assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'local edit\n')
  assert.equal(await fsp.readFile(path.join(work.dir, 'notes.txt'), 'utf8'), 'worker\n')
})

test('a file staged for deletion holds the branch back instead of failing the merge', async () => {
  // `git diff HEAD` alone only compares the working tree with HEAD. A `git rm`
  // leaves neither a file nor a worktree difference, so the guard saw a clean
  // path, let the merge recreate the file, and the user's removal was silently
  // undone — or, when git refused, turned into a raw stderr line. The index is
  // read too, so a staged change is the same `skipped` as an unstaged one.
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-staged-delete', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })

  await git(repo, ['rm', '-q', '--', 'notes.txt'])
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), 'D  notes.txt')

  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'skipped', outcomes[0].detail)
  assert.deepEqual(outcomes[0].files, ['notes.txt'])
  // The actionable remedy, not the raw merge failure.
  assert.match(outcomes[0].detail, /local \(or ignored\) files in notes\.txt/)
  assert.match(outcomes[0].detail, /git stash push -u --all/)
  assert.doesNotMatch(outcomes[0].detail, /fatal:|error:/)
  // The removal is still staged and the branch still holds the worker's bytes.
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), 'D  notes.txt')
  assert.equal(await fsp.readFile(path.join(work.dir, 'notes.txt'), 'utf8'), 'worker\n')
})

test('an untracked symlink is never treated as run-owned output', {
  skip: process.platform === 'win32' ? 'creating a file symlink needs a privilege the runners do not grant' : false,
}, async () => {
  // Backing a path up with readFile follows the link, and writing the bytes back
  // after a failed merge leaves a regular file where a symlink was. Same bytes
  // therefore cannot make a symlink removable: it is held back instead.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-link-file', index: 1 })
    await fsp.writeFile(path.join(work.dir, 'link.txt'), 'shared bytes\n', 'utf8')
    assert.equal((await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })).status, 'committed')

    await fsp.writeFile(path.join(repo, 'target.txt'), 'shared bytes\n', 'utf8')
    await fsp.symlink('target.txt', path.join(repo, 'link.txt'))
    assert.equal((await fsp.lstat(path.join(repo, 'link.txt'))).isSymbolicLink(), true)

    const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
    assert.equal(outcomes[0].status, 'skipped', outcomes[0].detail)
    assert.deepEqual(outcomes[0].files, ['link.txt'])
    // The link is untouched: not replaced by the file the branch committed.
    assert.equal((await fsp.lstat(path.join(repo, 'link.txt'))).isSymbolicLink(), true)
    assert.equal(await fsp.readFile(path.join(repo, 'target.txt'), 'utf8'), 'shared bytes\n')
  } finally {
    await removeTree(repo)
  }
})

test('an untracked file identical to the branch is treated as this run’s output', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-h', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'fresh.txt'), 'same bytes\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })

  // A previous attempt (or a host projection) already left the same bytes in
  // the shared checkout. They are run-owned, not a user edit.
  await fsp.writeFile(path.join(repo, 'fresh.txt'), 'same bytes\n', 'utf8')
  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'merged')
  assert.equal(await fsp.readFile(path.join(repo, 'fresh.txt'), 'utf8'), 'same bytes\n')
})

test('an ignored file in the main checkout is never overwritten by a merge', async () => {
  // The blocker: an ignored file does not appear in `git status`, so the merge
  // guard never saw it and `git merge` overwrote it with exit code 0.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-clobber', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'worker bytes\n', 'utf8')
  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['dist/out.txt'],
  })
  assert.equal(harvested.status, 'committed', harvested.detail)

  // The user already keeps an ignored file at that path, with different bytes.
  await fsp.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(repo, 'dist', 'out.txt'), 'user bytes\n', 'utf8')
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '', 'the conflict is invisible to the plain status')

  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/out.txt'],
  }])
  assert.equal(outcomes[0].status, 'skipped')
  assert.deepEqual(outcomes[0].files, ['dist/out.txt'])
  // The user's bytes are exactly as they were, and the branch still holds the
  // worker's version so neither side was lost.
  assert.equal(await fsp.readFile(path.join(repo, 'dist', 'out.txt'), 'utf8'), 'user bytes\n')
  assert.equal(await fsp.readFile(path.join(work.dir, 'dist', 'out.txt'), 'utf8'), 'worker bytes\n')
  assert.match(await git(repo, ['branch', '--list', work.branch]), new RegExp(`\\b${work.branch}$`, 'm'))
})

test('an ignored file identical to the branch is replaced by the merge, not held back', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-clobber-same', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'same bytes\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1, artifacts: ['dist/out.txt'] })

  await fsp.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(repo, 'dist', 'out.txt'), 'same bytes\n', 'utf8')
  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/out.txt'],
  }])
  assert.equal(outcomes[0].status, 'merged', outcomes[0].detail)
  assert.equal(await fsp.readFile(path.join(repo, 'dist', 'out.txt'), 'utf8'), 'same bytes\n')
})

test('a worker that commits its own ignored artifact is merged instead of released', async () => {
  // The second blocker: a self-committed worker leaves a clean checkout, so
  // harvest called it no-changes and the orchestrator released the worktree,
  // orphaning a branch that held the only copy of the file.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-self', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'self committed\n', 'utf8')
  await git(work.dir, ['add', '-f', '--', 'dist/out.txt'])
  await git(work.dir, ['commit', '-m', 'worker commit'])
  assert.equal((await git(work.dir, ['status', '--porcelain'])).trim(), '')

  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['dist/out.txt'],
  })
  assert.equal(harvested.status, 'committed', harvested.detail)
  assert.deepEqual(harvested.files, ['dist/out.txt'])
  assert.equal(harvested.declaredPresent, 1)
  assert.match(harvested.detail, /committed its own changes/)

  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/out.txt'],
  }])
  assert.equal(outcomes[0].status, 'merged', outcomes[0].detail)
  assert.equal(await fsp.readFile(path.join(repo, 'dist', 'out.txt'), 'utf8'), 'self committed\n')
  assert.equal((await git(repo, ['worktree', 'list', '--porcelain'])).includes(normalize(work.dir)), false)
})

test('a worker that commits a tracked file is harvested from its branch', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-self-tracked', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker committed\n', 'utf8')
  await git(work.dir, ['commit', '-am', 'worker commit'])
  assert.equal((await git(work.dir, ['status', '--porcelain'])).trim(), '')

  const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })
  assert.equal(harvested.status, 'committed', harvested.detail)
  assert.deepEqual(harvested.files, ['notes.txt'])
})

test('a branch merged by hand is released on the next pass instead of kept forever', async () => {
  const repo = await makeRepo()
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-hand', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })

  // Step 1: a local edit on the same path makes the first merge skip.
  await fsp.writeFile(path.join(repo, 'notes.txt'), 'local\n', 'utf8')
  const first = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(first[0].status, 'skipped')

  // Step 2: the user follows the printed instruction and merges by hand.
  await git(repo, ['checkout', '--', 'notes.txt'])
  await git(repo, ['merge', '--no-ff', '--no-edit', work.branch])
  assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'worker\n')

  // Step 3: the branch is now an ancestor of HEAD. It has nothing left to
  // merge, so it is released and recorded as no-changes instead of kept with a
  // no-op merge command and a false "no commit of its own".
  const second = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(second[0].status, 'no-changes', second[0].detail)
  assert.match(second[0].detail, /already merged into HEAD/)
  assert.equal(second[0].dir, null)
  assert.equal((await git(repo, ['worktree', 'list', '--porcelain'])).includes(normalize(work.dir)), false)
})

test('a checkout holding an undeclared ignored file is kept instead of deleted', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-debris', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'stray.txt'), 'not declared\n', 'utf8')

  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'kept-leftovers')
  assert.equal(normalize(outcomes[0].dir), normalize(work.dir))
  assert.match(outcomes[0].detail, /dist\/stray\.txt/)
  assert.equal(await fsp.readFile(path.join(work.dir, 'dist', 'stray.txt'), 'utf8'), 'not declared\n')
})

test('a declared directory is committed and merged instead of skipped', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-dir', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist', 'bundle'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'bundle', 'a.js'), 'a\n', 'utf8')
  await fsp.writeFile(path.join(work.dir, 'dist', 'bundle', 'b.js'), 'b\n', 'utf8')

  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['dist/bundle'],
  })
  assert.equal(harvested.status, 'committed', harvested.detail)
  assert.deepEqual(harvested.files.sort(), ['dist/bundle/a.js', 'dist/bundle/b.js'])

  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/bundle'],
  }])
  assert.equal(outcomes[0].status, 'merged', outcomes[0].detail)
  assert.equal(await fsp.readFile(path.join(repo, 'dist', 'bundle', 'a.js'), 'utf8'), 'a\n')
  assert.equal(await fsp.readFile(path.join(repo, 'dist', 'bundle', 'b.js'), 'utf8'), 'b\n')
})

test('a declared symlink pointing outside the checkout is refused and named', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'leak.txt\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-link-out', index: 1 })
  const outsideDir = await tempDir('dsh-secret-')
  const secret = path.join(outsideDir, 'secret.txt')
  await fsp.writeFile(secret, 'secret\n', 'utf8')
  await fsp.symlink(secret, path.join(work.dir, 'leak.txt'), 'file')
  // Ignored, so only the declaration could have pulled it in — and the
  // declaration is exactly what must not follow a link out of the checkout.
  assert.equal((await git(work.dir, ['status', '--porcelain'])).trim(), '')

  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['leak.txt'],
  })
  assert.equal(harvested.status, 'no-changes', harvested.detail)
  assert.match(harvested.detail, /symbolic link points outside the checkout/)
  // Nothing was committed, so no reference to the outside file reaches the
  // main tree.
  assert.equal((await git(work.dir, ['ls-files', '--', 'leak.txt'])).trim(), '')
  await assert.rejects(fsp.stat(path.join(repo, 'leak.txt')))
  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['leak.txt'],
  }])
  // The link is not a declared, committed artifact, so the checkout is not
  // released over it either — and it is debris, not an undelivered deliverable.
  assert.equal(outcomes[0].status, 'kept-leftovers')
  assert.equal(normalize(outcomes[0].dir), normalize(work.dir))
  assert.match(outcomes[0].detail, /leak\.txt/)
  assert.equal(await fsp.readFile(secret, 'utf8'), 'secret\n')
})

test('a non-ASCII ignored file in the main checkout is never overwritten', async () => {
  // git quotes non-ASCII paths as C-style octal escapes in the default
  // porcelain output, so the guard compared an escaped name with a raw one and
  // never matched. The merge then overwrote the user's file with exit code 0.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-unicode', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', '报告.txt'), 'worker bytes\n', 'utf8')
  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['dist/报告.txt'],
  })
  assert.equal(harvested.status, 'committed', harvested.detail)

  await fsp.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(repo, 'dist', '报告.txt'), 'user bytes\n', 'utf8')
  assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '')

  const outcomes = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/报告.txt'],
  }])
  assert.equal(outcomes[0].status, 'skipped')
  assert.deepEqual(outcomes[0].files, ['dist/报告.txt'])
  assert.equal(await fsp.readFile(path.join(repo, 'dist', '报告.txt'), 'utf8'), 'user bytes\n')
  assert.equal(await fsp.readFile(path.join(work.dir, 'dist', '报告.txt'), 'utf8'), 'worker bytes\n')
})

test('a checkout holding only build leftovers keeps the directory without claiming a deliverable', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'node_modules/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-deps', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'node_modules', 'pkg'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')

  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'kept-leftovers')
  assert.match(outcomes[0].files.join(','), /node_modules/)
  assert.equal(normalize(outcomes[0].dir), normalize(work.dir))
})

test('a kept artifact the user copied into the main checkout settles on the next pass', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-copied', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'copied\n', 'utf8')

  const first = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/out.txt'],
  }])
  assert.equal(first[0].status, 'kept-artifacts')

  // The user follows the printed instruction and copies the file by hand.
  await fsp.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(repo, 'dist', 'out.txt'), 'copied\n', 'utf8')

  // Without this the row stayed kept forever and a resume could never finish.
  const second = await manager.mergeAll([{
    index: 1,
    dir: work.dir,
    branch: work.branch,
    artifacts: ['dist/out.txt'],
  }])
  assert.equal(second[0].status, 'no-changes', second[0].detail)
  assert.match(second[0].detail, /already identical in the main checkout/)
  assert.equal(second[0].dir, null)
  assert.equal((await git(repo, ['worktree', 'list', '--porcelain'])).includes(normalize(work.dir)), false)
})

test('a declaration for the whole checkout is refused instead of walked', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-root', index: 1 })
  const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index: 1, artifacts: ['.'] })
  assert.equal(harvested.status, 'no-changes', harvested.detail)
  assert.match(harvested.detail, /declares the whole checkout/)
  assert.equal((await git(work.dir, ['ls-files'])).trim(), 'notes.txt')
})

test('a declared credential file is not force-added', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': '.env*\ncredentials/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-secret', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'credentials'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, '.env.local'), 'SECRET=1\n', 'utf8')
  await fsp.writeFile(path.join(work.dir, 'credentials', 'server.pem'), 'KEY\n', 'utf8')

  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['.env.local', 'credentials'],
  })
  assert.equal(harvested.status, 'no-changes', harvested.detail)
  assert.match(harvested.detail, /credential file/)
  assert.equal((await git(work.dir, ['ls-files', '--', '.env.local', 'credentials/server.pem'])).trim(), '')
})

test('every ssh private key name is kept out of the harvest, not just id_rsa', async () => {
  // `id_ed25519` was a private key to the guard and an ordinary deliverable to
  // the harvest, so a declared one was force-added into the branch. The three
  // call sites now share one list, and `id_rsa` keeps its old behaviour.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'id_*\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-secret-key-names', index: 1 })
    await fsp.writeFile(path.join(work.dir, 'id_rsa'), 'PRIVATE\n', 'utf8')
    await fsp.writeFile(path.join(work.dir, 'id_ed25519'), 'PRIVATE\n', 'utf8')

    const harvested = await manager.harvest({
      dir: work.dir,
      branch: work.branch,
      index: 1,
      artifacts: ['id_rsa', 'id_ed25519'],
    })
    assert.equal(harvested.status, 'no-changes', harvested.detail)
    assert.match(harvested.detail, /credential file/)
    assert.equal((await git(work.dir, ['ls-files', '--', 'id_rsa', 'id_ed25519'])).trim(), '')
  } finally {
    await removeTree(repo)
  }
})

test('a worker commit that carries id_ed25519 blocks the merge like id_rsa', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-secret-key-commit', index: 1 })
    await fsp.writeFile(path.join(work.dir, 'id_ed25519'), 'PRIVATE\n', 'utf8')
    await fsp.writeFile(path.join(work.dir, 'id_rsa'), 'PRIVATE\n', 'utf8')
    await fsp.writeFile(path.join(work.dir, 'report.txt'), 'report\n', 'utf8')
    await git(work.dir, ['add', '-A'])
    await git(work.dir, ['commit', '-m', 'worker commit'])

    const outcomes = await manager.mergeAll([{
      index: 1,
      dir: work.dir,
      branch: work.branch,
      artifacts: ['report.txt'],
    }])
    assert.equal(outcomes[0].status, 'blocked-credentials', outcomes[0].detail)
    assert.deepEqual(outcomes[0].files, ['id_ed25519', 'id_rsa'])
    assert.equal((await git(repo, ['ls-files', '--', 'id_ed25519', 'id_rsa', 'report.txt'])).trim(), '')
  } finally {
    await removeTree(repo)
  }
})

test('public keys are committed for every key type while private keys stay out', async () => {
  // `id_ed25519.pub` was refused while `id_rsa.pub` was allowed: one prefix
  // matched every `id_*` name, the other allowlisted a single public key.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'id_*\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-public-keys', index: 1 })
    const publicKeys = ['id_rsa.pub', 'id_dsa.pub', 'id_ecdsa.pub', 'id_ed25519.pub']
    const privateKeys = ['id_rsa', 'id_ed25519']
    for (const name of [...publicKeys, ...privateKeys]) {
      await fsp.writeFile(path.join(work.dir, name), 'key material\n', 'utf8')
    }

    const harvested = await manager.harvest({
      dir: work.dir,
      branch: work.branch,
      index: 1,
      artifacts: [...publicKeys, ...privateKeys],
    })
    assert.equal(harvested.status, 'committed', harvested.detail)
    const committed = (await git(work.dir, ['ls-files'])).trim().split('\n').sort()
    assert.deepEqual(committed, ['.gitignore', ...publicKeys, 'notes.txt'].sort())
  } finally {
    await removeTree(repo)
  }
})

test('a worker commit with public keys still merges', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-public-keys-merge', index: 1 })
    const publicKeys = ['id_rsa.pub', 'id_dsa.pub', 'id_ecdsa.pub', 'id_ed25519.pub']
    for (const name of publicKeys) {
      await fsp.writeFile(path.join(work.dir, name), 'key material\n', 'utf8')
    }
    await fsp.writeFile(path.join(work.dir, 'report.txt'), 'report\n', 'utf8')
    await git(work.dir, ['add', '-A'])
    await git(work.dir, ['commit', '-m', 'worker commit'])

    const outcomes = await manager.mergeAll([{
      index: 1,
      dir: work.dir,
      branch: work.branch,
      artifacts: ['report.txt'],
    }])
    assert.equal(outcomes[0].status, 'merged', outcomes[0].detail)
    assert.equal((await git(repo, ['ls-files', '--', ...publicKeys])).trim().split('\n').sort().join(','),
      [...publicKeys].sort().join(','))
  } finally {
    await removeTree(repo)
  }
})

test('private key backups and renames are kept out like the key itself', async () => {
  // The original list matched `^id_rsa` by prefix, so `id_rsa_backup` was a
  // credential; the shared list narrowed that to `id_rsa` and `id_rsa.<suffix>`
  // and let a copy of the key through. Prefix semantics are back for four keys.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'id_*\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-key-backups', index: 1 })
    const backups = ['id_rsa_backup', 'id_ed25519_backup', 'id_rsa-old', 'id_rsa.bak']
    for (const name of backups) {
      await fsp.writeFile(path.join(work.dir, name), 'PRIVATE\n', 'utf8')
    }

    const harvested = await manager.harvest({
      dir: work.dir,
      branch: work.branch,
      index: 1,
      artifacts: backups,
    })
    assert.equal(harvested.status, 'no-changes', harvested.detail)
    assert.match(harvested.detail, /credential file/)
    assert.equal((await git(work.dir, ['ls-files', '--', ...backups])).trim(), '')
  } finally {
    await removeTree(repo)
  }
})

test('a worker commit that carries a private key backup blocks the merge', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-key-backup-merge', index: 1 })
    const backups = ['id_rsa_backup', 'id_ed25519_backup']
    for (const name of backups) {
      await fsp.writeFile(path.join(work.dir, name), 'PRIVATE\n', 'utf8')
    }
    await fsp.writeFile(path.join(work.dir, 'report.txt'), 'report\n', 'utf8')
    await git(work.dir, ['add', '-A'])
    await git(work.dir, ['commit', '-m', 'worker commit'])

    const outcomes = await manager.mergeAll([{
      index: 1,
      dir: work.dir,
      branch: work.branch,
      artifacts: ['report.txt'],
    }])
    assert.equal(outcomes[0].status, 'blocked-credentials', outcomes[0].detail)
    assert.deepEqual(outcomes[0].files, [...backups].sort())
    assert.equal((await git(repo, ['ls-files', '--', ...backups, 'report.txt'])).trim(), '')
  } finally {
    await removeTree(repo)
  }
})

test('a large ignored tree does not overflow the merge guard', async () => {
  // `git status --ignored -uall` printed one line per generated file: 43k long
  // names produced 9,065,400 bytes, past the 8 MiB cap, and every merge became
  // an empty "skipped". `--ignored=matching` reports the directory once.
  //
  // The cap is shrunk instead of building that 8.7 MB tree. The overflow is
  // about bytes, not file count, and the real fixture ran long enough on
  // Windows to hit the CI job's 10-minute limit — a test that makes the
  // required check flaky is worse than one with a smaller cap.
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  try {
    await fsp.mkdir(path.join(repo, 'dist'), { recursive: true })
    const long = 'n'.repeat(185)
    await Promise.all(Array.from({ length: 300 }, (_, index) => fsp.writeFile(
      path.join(repo, 'dist', `${long}-${String(index).padStart(5, '0')}.js`), '',
    )))

    const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve(), maxBuffer: 12 * 1024 })
    const work = await manager.prepare({ runId: 'run-big-ignored', index: 1 })
    await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
    await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'artifact\n', 'utf8')
    const harvested = await manager.harvest({
      dir: work.dir,
      branch: work.branch,
      index: 1,
      artifacts: ['dist/out.txt'],
    })
    assert.equal(harvested.status, 'committed', harvested.detail)

    const outcomes = await manager.mergeAll([{
      index: 1,
      dir: work.dir,
      branch: work.branch,
      artifacts: ['dist/out.txt'],
    }])
    assert.equal(outcomes[0].status, 'merged', outcomes[0].detail)
    assert.equal(await fsp.readFile(path.join(repo, 'dist', 'out.txt'), 'utf8'), 'artifact\n')
  } finally {
    await removeTree(repo)
  }
})

test('a large untracked tree does not overflow the merge guard', async () => {
  // `--ignored=matching` fixed the ignored case only. With no ignore rule at
  // all — a checkout that ran `npm install` without a `.gitignore` — the guard's
  // own `git status --porcelain -z -uall` printed 8,526,014 bytes for 42k
  // generated files and overflowed the same 8 MiB buffer, so every merge became
  // an empty "skipped" and the run stayed partial. `-unormal` reports the
  // directory once; the cap is shrunk instead of building that tree.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    // 300 names are plenty to overflow the shrunken cap (about 56 KB of status
    // output) while staying under the Windows path limit, which the 8.7 MB
    // fixture could not.
    const long = 'n'.repeat(160)
    await fsp.mkdir(path.join(repo, 'node_modules'))
    await Promise.all(Array.from({ length: 300 }, (_, index) => fsp.writeFile(
      path.join(repo, 'node_modules', `${long}-${String(index).padStart(5, '0')}.js`), '',
    )))

    const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve(), maxBuffer: 12 * 1024 })
    const work = await manager.prepare({ runId: 'run-big-untracked', index: 1 })
    await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker\n', 'utf8')
    const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })
    assert.equal(harvested.status, 'committed', harvested.detail)

    const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
    assert.equal(outcomes[0].status, 'merged', outcomes[0].detail)
    assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'worker\n')
  } finally {
    await removeTree(repo)
  }
})

test('a flat root of untracked files does not overflow the merge guard', async () => {
  // `-unormal` collapses an untracked *directory*, never the repository root.
  // Red team measured 52,000 long-named files sitting directly in the root:
  // `git status --porcelain -z -unormal` printed 9,048,000 bytes, past the 8 MiB
  // cap, and every merge became an empty "skipped" — the run stayed partial
  // forever. The guard now asks only about the paths the branch changes, so a
  // huge unrelated untracked root cannot reach the merge at all. The cap is
  // shrunk instead of building that tree: the overflow is about bytes.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const long = 'r'.repeat(160)
    await Promise.all(Array.from({ length: 300 }, (_, index) => fsp.writeFile(
      path.join(repo, `${long}-${String(index).padStart(5, '0')}.log`), '',
    )))

    const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve(), maxBuffer: 12 * 1024 })
    const work = await manager.prepare({ runId: 'run-flat-root', index: 1 })
    await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker\n', 'utf8')
    const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })
    assert.equal(harvested.status, 'committed', harvested.detail)

    const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
    assert.equal(outcomes[0].status, 'merged', outcomes[0].detail)
    assert.equal(await fsp.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'worker\n')
  } finally {
    await removeTree(repo)
  }
})

test('a flat untracked root still holds back a branch that overwrites one of its files', async () => {
  // Dropping the whole-tree status must not degrade into "nothing can overlap":
  // the only evidence left is the file itself, so this case proves the per-path
  // check still runs while the root is too large to list.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    // 80 characters, not 160: this name also has to exist inside the worker's
    // worktree, and that path already carries the temp directory, the pool and
    // the run id. 300 names of 86 characters are still about 26 KB of status
    // output — twice the shrunken cap — while staying under Windows' MAX_PATH.
    const long = 'r'.repeat(80)
    const name = `${long}-00000.log`
    await Promise.all(Array.from({ length: 300 }, (_, index) => fsp.writeFile(
      path.join(repo, `${long}-${String(index).padStart(5, '0')}.log`), '',
    )))

    const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve(), maxBuffer: 12 * 1024 })
    const work = await manager.prepare({ runId: 'run-flat-clash', index: 1 })
    // The branch writes one of those names, with different bytes than the copy
    // already in the main checkout.
    await fsp.writeFile(path.join(work.dir, name), 'branch bytes\n', 'utf8')
    const harvested = await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })
    assert.equal(harvested.status, 'committed', harvested.detail)
    await fsp.writeFile(path.join(repo, name), 'user bytes\n', 'utf8')

    const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
    assert.equal(outcomes[0].status, 'skipped', outcomes[0].detail)
    assert.deepEqual(outcomes[0].files, [name])
    assert.equal(await fsp.readFile(path.join(repo, name), 'utf8'), 'user bytes\n')
  } finally {
    await removeTree(repo)
  }
})

test('status collapses an untracked directory instead of failing on its size', async () => {
  // The auto policy reads this before choosing the shared directory. `-uall`
  // listed every file under an untracked directory, overflowed the cap and made
  // the checkout look clean; `-unormal` reports the directory once.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const long = 'n'.repeat(160)
    await fsp.mkdir(path.join(repo, 'node_modules'))
    await Promise.all(Array.from({ length: 300 }, (_, index) => fsp.writeFile(
      path.join(repo, 'node_modules', `${long}-${String(index).padStart(5, '0')}.js`), '',
    )))

    const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve(), maxBuffer: 12 * 1024 })
    const read = await manager.status()
    assert.equal(read.ok, true, read.reason)
    assert.deepEqual(read.entries.map(entry => entry.path), ['node_modules/'])
  } finally {
    await removeTree(repo)
  }
})

test('an unreadable checkout still says what the output cap means', async () => {
  const repo = await makeRepo()
  try {
    const manager = createWorkspaceManager({
      baseDir: repo,
      sleep: () => Promise.resolve(),
      exec: async (command, args, options) => {
        if (args[0] === 'status') {
          const error = new Error('stdout maxBuffer length exceeded')
          error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          error.stdout = ''
          error.stderr = ''
          throw error
        }
        return execFileAsync(command, args, options)
      },
    })
    const read = await manager.status()
    assert.equal(read.ok, false)
    // Not "cannot read ...: ;" — the error itself is what the user needs to see.
    assert.match(read.reason, /cannot read the main checkout: stdout maxBuffer length exceeded/)
    // And it has to be actionable: a cap failure names the limit and the two
    // ways out, because "maxBuffer exceeded" alone gives the user nothing to do.
    assert.match(read.reason, /only untracked subdirectories are collapsed/)
    assert.match(read.reason, /\.gitignore rule for node_modules/)
  } finally {
    await removeTree(repo)
  }
})

test('an untracked directory only blocks the paths that really exist', async () => {
  // Reporting an untracked directory once must not turn into "the whole
  // directory is in the way": a branch that adds a new file inside it is fine,
  // while one that overwrites an untracked file is not.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    await fsp.mkdir(path.join(repo, 'generated'))
    await fsp.writeFile(path.join(repo, 'generated', 'keep.txt'), 'user copy\n', 'utf8')
    const manager = managerFor(repo)

    const clash = await manager.prepare({ runId: 'run-untracked', index: 1 })
    await fsp.mkdir(path.join(clash.dir, 'generated'))
    await fsp.writeFile(path.join(clash.dir, 'generated', 'keep.txt'), 'branch copy\n', 'utf8')
    assert.equal((await manager.harvest({ dir: clash.dir, branch: clash.branch, index: 1 })).status, 'committed')

    const fresh = await manager.prepare({ runId: 'run-untracked', index: 2 })
    await fsp.mkdir(path.join(fresh.dir, 'generated'))
    await fsp.writeFile(path.join(fresh.dir, 'generated', 'fresh.txt'), 'branch copy\n', 'utf8')
    assert.equal((await manager.harvest({ dir: fresh.dir, branch: fresh.branch, index: 2 })).status, 'committed')

    const outcomes = await manager.mergeAll([
      { index: 1, dir: clash.dir, branch: clash.branch },
      { index: 2, dir: fresh.dir, branch: fresh.branch },
    ])
    assert.equal(outcomes[0].status, 'skipped', outcomes[0].detail)
    assert.deepEqual(outcomes[0].files, ['generated/keep.txt'])
    assert.equal(await fsp.readFile(path.join(repo, 'generated', 'keep.txt'), 'utf8'), 'user copy\n')
    assert.equal(outcomes[1].status, 'merged', outcomes[1].detail)
    assert.equal(await fsp.readFile(path.join(repo, 'generated', 'fresh.txt'), 'utf8'), 'branch copy\n')
  } finally {
    await removeTree(repo)
  }
})

test('a worker commit holding a credential file is refused instead of merged', async () => {
  // The harvest filter only sees files it stages itself. A worker that runs
  // `git add -A && git commit` puts `.env` on the branch before harvest looks,
  // where the old detail still claimed it had been "kept out" and the merge
  // copied it into the main checkout.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-worker-secret', index: 1 })
    await fsp.writeFile(path.join(work.dir, '.env'), 'SECRET=1\n', 'utf8')
    await fsp.writeFile(path.join(work.dir, 'report.txt'), 'report\n', 'utf8')
    await git(work.dir, ['add', '-A'])
    await git(work.dir, ['commit', '-m', 'worker commit'])
    assert.equal((await git(work.dir, ['ls-files', '--', '.env'])).trim(), '.env')

    const harvested = await manager.harvest({
      dir: work.dir,
      branch: work.branch,
      index: 1,
      artifacts: ['report.txt'],
    })
    assert.equal(harvested.status, 'committed', harvested.detail)
    // The old wording described a commit that did contain the file.
    assert.match(harvested.detail, /were committed by the worker/)
    assert.doesNotMatch(harvested.detail, /kept out of the harvest commit/)

    const outcomes = await manager.mergeAll([{
      index: 1,
      dir: work.dir,
      branch: work.branch,
      artifacts: ['report.txt'],
    }])
    assert.equal(outcomes[0].status, 'blocked-credentials', outcomes[0].detail)
    assert.deepEqual(outcomes[0].files, ['.env'])
    assert.match(outcomes[0].detail, /credential file\(s\) \.env/)
    assert.match(outcomes[0].detail, /copy secrets into the main checkout/)
    // Nothing landed, and nothing was deleted: the branch is what the user fixes.
    assert.equal((await git(repo, ['ls-files', '--', '.env', 'report.txt'])).trim(), '')
    assert.equal(await fsp.access(path.join(repo, '.env')).then(() => true, () => false), false)
    assert.match(await git(repo, ['rev-parse', '--verify', work.branch]), /^[0-9a-f]{40}/)
    const worktrees = await git(repo, ['worktree', 'list', '--porcelain'])
    // The path is printed in the platform's own form — forward slashes and its
    // own casing on Windows — so the branch line is the stable proof that the
    // worktree is still registered; the directory itself is checked separately.
    assert.ok(worktrees.includes(`branch refs/heads/${work.branch}`), `the kept worktree is still registered: ${worktrees}`)
    assert.equal((await fsp.stat(work.dir)).isDirectory(), true)
  } finally {
    await removeTree(repo)
  }
})

test('credential templates are committed while the real files stay out', async () => {
  // `.env.example` and `id_rsa.pub` exist to be committed; refusing them made
  // the guard look broken. `.env.production` and a private key are still
  // credentials, so the exception has to stay narrow.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-secret-template', index: 1 })
    const fixture = {
      '.env.example': 'SECRET=\n',
      '.env.sample': 'SECRET=\n',
      '.env.template': 'SECRET=\n',
      '.env.production': 'SECRET=1\n',
      'id_rsa.pub': 'ssh-rsa AAAA\n',
      'id_rsa': 'PRIVATE\n',
    }
    for (const [name, body] of Object.entries(fixture)) {
      await fsp.writeFile(path.join(work.dir, name), body, 'utf8')
    }

    const harvested = await manager.harvest({
      dir: work.dir,
      branch: work.branch,
      index: 1,
      artifacts: ['.env.example', '.env.sample', '.env.template', 'id_rsa.pub'],
    })
    assert.equal(harvested.status, 'committed', harvested.detail)
    assert.doesNotMatch(harvested.detail, /declared path\(s\) not included/)
    const committed = (await git(work.dir, ['ls-files'])).trim().split('\n').sort()
    assert.deepEqual(committed, ['.env.example', '.env.sample', '.env.template', 'id_rsa.pub', 'notes.txt'])
    // The narrowed exception did not open the door for the real files.
    assert.equal((await git(work.dir, ['ls-files', '--', '.env.production', 'id_rsa'])).trim(), '')
  } finally {
    await removeTree(repo)
  }
})

test('a per-environment env template is allowed while a local override is not', async () => {
  // `.env.development.example` is the same kind of template as `.env.example`;
  // `.env.example.local` is where real values land, so the exception stops
  // before a suffix that is not one of the template words.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  try {
    const manager = managerFor(repo)
    const work = await manager.prepare({ runId: 'run-secret-per-env', index: 1 })
    await fsp.writeFile(path.join(work.dir, '.env.development.example'), 'SECRET=\n', 'utf8')
    await fsp.writeFile(path.join(work.dir, '.env.example.local'), 'SECRET=1\n', 'utf8')

    const harvested = await manager.harvest({
      dir: work.dir,
      branch: work.branch,
      index: 1,
      artifacts: ['.env.development.example', '.env.example.local'],
    })
    assert.equal(harvested.status, 'committed', harvested.detail)
    assert.equal(
      (await git(work.dir, ['ls-files', '--', '.env.development.example'])).trim(),
      '.env.development.example',
    )
    assert.equal((await git(work.dir, ['ls-files', '--', '.env.example.local'])).trim(), '')
    assert.match(harvested.detail, /\.env\.example\.local/)
  } finally {
    await removeTree(repo)
  }
})

test('a git failure with empty stderr still reports its own message', async () => {
  const repo = await makeRepo()
  const manager = createWorkspaceManager({
    baseDir: repo,
    sleep: () => Promise.resolve(),
    exec: async (command, args, options) => {
      // The guard's own targeted read, not a whole-tree status: ls-files is the
      // "is this path tracked" question, and it is now the one place a merge can
      // still be held back by an unreadable main checkout.
      if (args[0] === 'ls-files') {
        const error = new Error('stdout maxBuffer exceeded')
        error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        error.stdout = ''
        error.stderr = ''
        throw error
      }
      return execFileAsync(command, args, options)
    },
  })
  const work = await manager.prepare({ runId: 'run-buffer', index: 1 })
  await fsp.writeFile(path.join(work.dir, 'notes.txt'), 'worker\n', 'utf8')
  await manager.harvest({ dir: work.dir, branch: work.branch, index: 1 })

  const outcomes = await manager.mergeAll([{ index: 1, dir: work.dir, branch: work.branch }])
  assert.equal(outcomes[0].status, 'skipped')
  // Not "cannot read ...: ;" — the error itself is what the user needs to see.
  assert.match(outcomes[0].detail, /stdout maxBuffer exceeded/)
  assert.doesNotMatch(outcomes[0].detail, /:\s*;/)
  assert.match(outcomes[0].detail, /the branch and worktree were kept/)
  // The branch and its checkout survive: a read failure is never permission to
  // discard work.
  assert.match(await git(repo, ['rev-parse', '--verify', work.branch]), /^[0-9a-f]{40}/)
  assert.equal((await fsp.stat(work.dir)).isDirectory(), true)
})

test('a credential file is kept out of the harvest commit even without an ignore rule', async () => {
  // The declaration filter only stops force-add. Without an ignore rule,
  // `git add -A` staged `.env` anyway, so the commit has to drop it explicitly.
  const repo = await makeRepo({ 'notes.txt': 'line one\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-secret-add', index: 1 })
  await fsp.writeFile(path.join(work.dir, '.env'), 'SECRET=1\n', 'utf8')
  await fsp.writeFile(path.join(work.dir, 'report.txt'), 'report\n', 'utf8')

  const harvested = await manager.harvest({
    dir: work.dir,
    branch: work.branch,
    index: 1,
    artifacts: ['.env', 'report.txt'],
  })
  assert.equal(harvested.status, 'committed', harvested.detail)
  assert.match(harvested.detail, /kept out of this commit/)
  assert.equal((await git(work.dir, ['ls-files', '--', '.env'])).trim(), '')
  assert.equal((await git(work.dir, ['ls-files', '--', 'report.txt'])).trim(), 'report.txt')
})

test('describeWorkspace turns merge outcomes into lines a user can act on', () => {
  const lines = describeWorkspace({
    mode: 'git-worktree',
    base: 'C:\\repo',
    root: 'C:\\state\\workspaces',
    merges: [
      { index: 1, status: 'merged', branch: 'superagent/r-w1' },
      { index: 2, status: 'no-changes' },
      { index: 3, status: 'conflict', branch: 'superagent/r-w3', dir: 'C:\\state\\workspaces\\r\\w3', files: ['a.js', 'b.js'] },
      { index: 4, status: 'skipped', branch: 'superagent/r-w4', detail: 'the main working directory has uncommitted changes' },
      { index: 5, status: 'kept-artifacts', branch: 'superagent/r-w5', dir: 'C:\\state\\workspaces\\r\\w5', files: ['dist/out.txt'] },
      { index: 6, status: 'kept-leftovers', branch: 'superagent/r-w6', dir: 'C:\\state\\workspaces\\r\\w6', files: ['node_modules/pkg/index.js'] },
      { index: 7, status: 'blocked-credentials', branch: 'superagent/r-w7', dir: 'C:\\state\\workspaces\\r\\w7', files: ['.env'], detail: 'the branch commits credential file(s) .env' },
    ],
  })
  const text = lines.join('\n')
  assert.match(text, /each worker ran in its own git worktree/)
  // The scope is stated on every isolated run: a worktree is a worker
  // boundary, and the other children of the run are not inside it.
  assert.match(text, /隔离范围仅限 worker/)
  assert.match(text, /\[1\] merged back/)
  assert.match(text, /\[2\] changed no files/)
  assert.match(text, /workspace conflict: \[3\] a\.js, b\.js/)
  assert.match(text, /git -C "C:\\repo" merge superagent\/r-w3/)
  assert.match(text, /\[4\] not merged \(skipped\)/)
  // A held-back merge is still finishable by hand, so the line says how.
  assert.match(text, /branch superagent\/r-w4 kept/)
  assert.match(text, /Finish with: git -C "C:\\repo" merge --no-ff superagent\/r-w4/)
  // A declared artifact that never left its checkout gets its own sentence:
  // "changed no files" would be a lie about a file that exists on disk. The
  // remedy is a copy or an explicit commit, because merging the branch may
  // already be a no-op.
  assert.match(text, /\[5\] 保留了 worktree 中的文件但未合并 — dist\/out\.txt/)
  assert.match(text, /先把这些文件从 worktree 复制到 C:\\repo/)
  assert.match(text, /git add -f/)
  assert.match(text, /git -C "C:\\repo" merge superagent\/r-w5/)
  // Build leftovers are not an undelivered deliverable: they are named, but the
  // line says the run is not downgraded and gives no copy instruction.
  assert.match(text, /\[6\] 没有需要合并的内容，但 worktree 被保留/)
  assert.match(text, /run 不因此降级/)
  assert.doesNotMatch(text.split('\n').find(line => line.includes('[6]')), /复制到 C:\\repo/)
  // A credential hit is not a merge to finish: the line must not hand out the
  // merge command that would copy `.env` into the main checkout.
  const credentialLine = text.split('\n').find(line => line.includes('[7]'))
  assert.match(credentialLine, /拒绝合并/)
  assert.match(credentialLine, /合并会把密钥带进主 checkout/)
  assert.match(credentialLine, /git -C "C:\\state\\workspaces\\r\\w7" rm --cached \.env/)
  assert.match(credentialLine, /merge --no-ff superagent\/r-w7/)
  assert.doesNotMatch(credentialLine, /Finish with/)
})

test('describeWorkspace repeats a workspace base warning instead of hiding it', () => {
  const text = describeWorkspace({
    mode: 'git-worktree',
    base: 'D:\\DSH测试',
    root: 'D:\\DSH测试\\.superagent\\worktrees',
    baseNote: 'workspaceRoot D:/dsh/work/smoke-repo is not this session\'s directory (D:\\DSH测试), '
      + "so isolation used the session directory; set workspaceBase: 'config' to keep the configured one",
    merges: [],
  }).join('\n')
  assert.match(text, /workspace warning: workspaceRoot D:\/dsh\/work\/smoke-repo is not this session's directory/)
  assert.match(text, /workspaceBase: 'config'/)
})

test('describeWorkspace explains an unavailable environment and an empty record', () => {
  assert.deepEqual(describeWorkspace(null), [])
  assert.deepEqual(describeWorkspace({ mode: 'off' }), [])
  const text = describeWorkspace({
    mode: 'unavailable',
    base: '/repo',
    reason: '/repo is not a git working tree, so a per-worker worktree cannot be created',
  }).join('\n')
  assert.match(text, /isolation was requested but is unavailable/)
  assert.match(text, /workers shared \/repo/)
  assert.match(
    describeWorkspace({ mode: 'git-worktree', base: '/repo', deferred: 'the run stopped before merging' }).join('\n'),
    /not merged — the run stopped before merging/,
  )
})

test('release refuses to delete a declared artifact that exists only in the checkout', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-release-only', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'only here\n', 'utf8')

  // A harvest that failed to see the ignored file would pass the declaration
  // here with nothing committed. "The caller listed it" is not evidence that
  // the file was delivered, so the only copy keeps the checkout.
  const released = await manager.release({
    dir: work.dir,
    branch: work.branch,
    declared: ['dist/out.txt'],
  })
  assert.equal(released.released, false)
  assert.deepEqual(released.files, ['dist/out.txt'])
  assert.equal(await fsp.readFile(path.join(work.dir, 'dist', 'out.txt'), 'utf8'), 'only here\n')
  assert.match(await git(repo, ['branch', '--list', work.branch]), /superagent\/run-release-only-w1$/m)
})

test('release deletes a checkout whose declared artifact is already in the main checkout', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  const manager = managerFor(repo)
  const work = await manager.prepare({ runId: 'run-release-copied', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'delivered\n', 'utf8')
  // The user followed the printed instruction and copied the file out, so the
  // checkout holds a duplicate and not the only copy.
  await fsp.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(repo, 'dist', 'out.txt'), 'delivered\n', 'utf8')

  const released = await manager.release({
    dir: work.dir,
    branch: work.branch,
    declared: ['dist/out.txt'],
  })
  assert.equal(released.released, true, released.detail)
  assert.equal(normalize(await git(repo, ['worktree', 'list', '--porcelain'])).includes(normalize(work.dir)), false)
})

test('release compares declared artifacts against the repository toplevel, not the session subdirectory', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  // `workspaceBase: 'session'` runs the session in a repository subdirectory
  // (the monorepo default), while the merge target stays the toplevel. Comparing
  // against the session directory made every declared artifact look like the
  // only copy and kept the worktree forever.
  const session = path.join(repo, 'packages', 'app')
  await fsp.mkdir(session, { recursive: true })
  const manager = createWorkspaceManager({ baseDir: session, sleep: () => Promise.resolve() })
  const work = await manager.prepare({ runId: 'run-subdir', index: 1 })
  assert.equal(work.ok, true, work.reason)
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(work.dir, 'dist', 'out.txt'), 'delivered\n', 'utf8')
  await fsp.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fsp.writeFile(path.join(repo, 'dist', 'out.txt'), 'delivered\n', 'utf8')

  const released = await manager.release({
    dir: work.dir,
    branch: work.branch,
    declared: ['dist/out.txt'],
  })
  assert.equal(released.released, true, released.detail)
  assert.equal(normalize(await git(repo, ['worktree', 'list', '--porcelain'])).includes(normalize(work.dir)), false)
})

test('release names an ignored directory when the full ignored listing overflows', async () => {
  const repo = await makeRepo({ 'notes.txt': 'line one\n', '.gitignore': 'dist/\n' })
  // `--ignored -uall` prints every file under dist/; the cap turns that into a
  // size problem. `--ignored=matching` collapses the directory into one entry,
  // so the checkout is kept for a reason the user can act on.
  const manager = createWorkspaceManager({ baseDir: repo, sleep: () => Promise.resolve(), maxBuffer: 4 * 1024 })
  const work = await manager.prepare({ runId: 'run-ignored-cap', index: 1 })
  await fsp.mkdir(path.join(work.dir, 'dist'), { recursive: true })
  for (let index = 0; index < 200; index++) {
    await fsp.writeFile(path.join(work.dir, 'dist', `${'x'.repeat(60)}-${index}.txt`), 'x\n', 'utf8')
  }

  const released = await manager.release({ dir: work.dir, branch: work.branch })
  assert.equal(released.released, false)
  assert.deepEqual(released.files, ['dist/'])
  assert.match(released.detail, /dist\//)
  assert.doesNotMatch(released.detail, /maxBuffer|output cap/)
})
