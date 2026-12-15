/**
 * Per-worker working-directory isolation for dsh-superagent.
 *
 * Why git worktrees instead of a directory copy: the merge-back step is the
 * hard half of isolation, and git already owns a three-way merge with conflict
 * detection, a durable record of both sides, and one command the user can run
 * to finish by hand. A plain recursive copy would need a diff3 implementation
 * (a dependency) or would silently overwrite the main checkout (the bug this
 * feature exists to fix). A worktree is also cheap: it shares the object
 * database and the ignore rules, so a worker sees the same repository.
 *
 * Isolation has two parts. The host `startActivation` request takes a `cwd`, so
 * each worker starts inside its own worktree and relative writes land there.
 * The prompt names the same absolute path as a second line of defense, and every
 * worker gets a real branch so whatever it wrote is captured and merged back
 * with git rather than trusted. A worker that ignores both still cannot damage a
 * sibling worker's branch; it would edit the main checkout, which the
 * deliverable check reports as `misplaced` instead of silently accepting it.
 *
 * Where the checkouts live is not cosmetic. The host's `workspace-write`
 * sandbox takes its writable boundary from the session's immutable `cwd` — the
 * directory the host was started in — which a delegated child inherits from its
 * parent and a `working-directory` change does not move. A checkout under the
 * state directory, or inside a repository the host was not started in, is
 * outside that boundary: every worker write is denied no matter what `cwd` the
 * activation requests. The pool is therefore anchored to the boundary — the
 * repository when it sits inside the boundary, otherwise the boundary itself —
 * at `<anchor>/.superagent/worktrees/<runId>/w<n>`, mirroring the host's own
 * worktree service (`.agents/worktrees`). The pool carries its own
 * `.gitignore`, so those checkouts never appear as untracked files and never
 * block the merge.
 *
 * Nothing here imports the host: git is spawned directly, so the module is
 * testable against real temporary repositories.
 *
 * @module dsh-superagent/workspace
 */
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Attempts for a git call that lost a race for one of git's own lock files. */
const LOCK_ATTEMPTS = 6
/** First backoff for such a race; each retry doubles it. */
const LOCK_BACKOFF_MS = 120

/**
 * Environment for every git call: never prompt (a worker's terminal is not
 * attached), never page, and keep output parseable.
 */
function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_OPTIONAL_LOCKS: '0',
  }
}

/**
 * Run one git command.
 *
 * A missing binary and a failing command are different problems — the first
 * disables isolation, the second is a repository state the user must see — so
 * the missing-binary case gets its own error code instead of a generic string.
 *
 * @param {string} cwd - directory to run in.
 * @param {string[]} args - git arguments.
 * @param {{ exec?: Function, maxBuffer?: number }} [options] - command runner and
 *   output cap, both injectable: a test can shrink the cap instead of building
 *   an eight-megabyte fixture to prove an output overflow is handled.
 * @returns {Promise<{ ok: boolean, code: number | string, stdout: string, stderr: string }>}
 */
async function git(cwd, args, { exec = execFileAsync, maxBuffer = 8 * 1024 * 1024 } = {}) {
  try {
    const { stdout, stderr } = await exec('git', args, {
      cwd,
      env: gitEnv(),
      windowsHide: true,
      timeout: 60 * 1000,
      maxBuffer,
    })
    return { ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
  } catch (error) {
    if (typeof error?.code === 'string' && ['ENOENT', 'EACCES'].includes(error.code)) {
      const missing = new Error('git is not available on PATH, so a per-worker worktree cannot be created')
      missing.code = 'git-missing'
      throw missing
    }
    return {
      ok: false,
      code: error?.code ?? 1,
      stdout: String(error?.stdout ?? ''),
      // A maxBuffer overflow leaves stderr empty; reporting that empty string
      // turned a real failure into "error: ;" with no information. Fall back to
      // the error's own message so a status line always says something.
      stderr: String(error?.stderr ?? '').trim()
        ? String(error.stderr)
        : String(error?.message ?? error),
    }
  }
}

/** First non-empty line of a git error, collapsed for a status line. */
function firstLine(text) {
  const lines = String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean)
  // git prints progress ("Preparing worktree ...") before the line that says
  // what actually went wrong, so prefer an explicit fatal/error line.
  return lines.find(line => /fatal:|error:/i.test(line)) ?? lines[0] ?? ''
}

/**
 * An actionable suffix for a `git status` that hit the output cap.
 *
 * `-unormal` collapses an untracked directory, not a flat root: tens of
 * thousands of generated files sitting directly in the repository root are still
 * printed one per line. Reporting only "maxBuffer exceeded" leaves the user with
 * nothing to do, so say what the limit is, why it is hit, and the two ways out.
 *
 * The merge guard no longer reads the whole checkout — it asks about the paths a
 * branch changes — so this reaches the two callers that still need every path:
 * the auto policy's `status()` and the release gate.
 */
function outputCapHint(result, maxBuffer) {
  const overflowed = result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    || /maxbuffer/i.test(`${result.stderr} ${result.stdout}`)
  if (!overflowed) return ''
  return `; the output cap is ${Math.round(maxBuffer / 1024)} KiB and only untracked subdirectories are `
    + 'collapsed — thousands of generated files sitting directly in the repository root are still listed '
    + 'one by one. Ignore the generated path (a .gitignore rule for node_modules, dist, ...) or move those '
    + 'files into a subdirectory, then resume'
}

/** Repository-relative key for comparing a status path with a branch diff. */
function relativeKey(value) {
  const key = path.posix.normalize(String(value).replace(/\\/g, '/')).replace(/^\.\//, '')
  // `normalize('')` and `normalize('.')` both give '.', which is not a path.
  return key === '.' ? '' : key
}

/**
 * Split a path list so one git invocation stays inside a platform's argument
 * limit. The merge guard asks about the paths a branch changes — small next to a
 * whole checkout, but not bounded by anything this module controls.
 */
function batches(list, size = 100) {
  // An empty slice would turn `git ls-files --` into "list every tracked file",
  // so an empty list runs no command at all.
  if (list.length === 0) return []
  if (list.length <= size) return [list]
  const out = []
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size))
  return out
}

/**
 * Parse `git status --porcelain -z` into one entry per path.
 *
 * NUL-separated output is used rather than the newline form because git quotes
 * any path it considers unusual — including every non-ASCII name, printed as
 * C-style octal escapes. A quoted path never equals the path a diff reports, so
 * a Chinese artifact name silently defeated the merge guard. With `-z`, paths
 * are raw bytes.
 *
 * The XY pair is kept: the merge guard needs to tell an untracked file (which
 * this run may have produced) from a modified one (which is the user's). A
 * rename prints the new path, then the old one as a separate NUL field.
 *
 * @param {string} stdout - porcelain output.
 * @returns {Array<{ x: string, y: string, path: string, untracked: boolean, ignored: boolean }>}
 */
function parseStatusZ(stdout) {
  const entries = []
  const fields = String(stdout ?? '').split('\0')
  for (let index = 0; index < fields.length; index++) {
    const record = fields[index]
    if (record.length < 4) continue
    const x = record[0]
    const y = record[1]
    const body = record.slice(3)
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') index += 1
    entries.push({
      x,
      y,
      path: body,
      untracked: x === '?' && y === '?',
      // `--ignored` prints "!! path". Such a file is invisible to the default
      // status and to the merge guard, which is exactly how a merge used to
      // overwrite it.
      ignored: x === '!' && y === '!',
    })
  }
  return entries
}

/** Split a NUL-separated path list from a `-z` git command. */
function splitZ(stdout) {
  return String(stdout ?? '').split('\0').map(line => line.trim()).filter(Boolean)
}

/**
 * Compare filesystem paths the way the OS does. git reports worktree paths with
 * forward slashes on Windows, which never equals a native `path.resolve`.
 */
function samePath(value) {
  const resolved = path.resolve(String(value))
  return process.platform === 'win32' ? resolved.replace(/\\/g, '/').toLowerCase() : resolved
}

async function realpathAllowMissing(target) {
  let cursor = path.resolve(target)
  const missing = []
  for (;;) {
    try {
      const real = await fsp.realpath(cursor)
      return path.join(real, ...missing.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = path.dirname(cursor)
      if (parent === cursor) return path.resolve(target)
      missing.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

/** True when `child` is `parent` or lives under it, compared the OS way. */
function within(parent, child) {
  const base = samePath(parent)
  const target = samePath(child)
  return target === base || target.startsWith(base.endsWith('/') ? base : `${base}/`)
}

/** A quoted path, so a directory with spaces can be pasted into a shell. */
function quote(value) {
  return `"${String(value).replace(/"/g, '')}"`
}

/** How many files one declared path may contribute before the rest are refused. */
const DECLARED_WALK_LIMIT = 500
/** How deep a declared directory is walked; a symlink loop is refused earlier. */
const DECLARED_WALK_DEPTH = 8

/**
 * Basenames that are never force-added, even when a plan declares them.
 *
 * A declaration is written by a model, and a model that names `.` or a whole
 * directory can sweep a credential file into the branch — where it becomes a
 * permanent git object. The planner is not a security boundary, so this one is.
 */
const SECRET_BASENAMES = Object.freeze([
  /^\.env(?:\.|$)/i,
  /\.pem$/i,
  /^id_rsa/i,
  /^\.npmrc$/i,
])

/**
 * Credential-looking names that are meant to be committed.
 *
 * A template is the opposite of a secret — it is the file a repository ships so
 * the next person knows which variables to set — and refusing it made the
 * guard look broken to anyone whose plan legitimately writes one. `id_rsa.pub`
 * is public by construction. The allowlist is matched first, so `.env.example`
 * and `.env.development.example` win over the broader `.env` pattern while
 * `.env.example.local` (which can hold real values) stays blocked.
 */
const PUBLIC_SECRET_NAMES = Object.freeze([
  /^\.env(\..+)?\.(?:example|sample|template|dist)$/i,
  /^id_rsa\.pub$/i,
])

/** True when `name` looks like a credential and is not a known public template. */
function isSecretBasename(name) {
  const base = path.posix.basename(String(name ?? ''))
  if (!base) return false
  if (PUBLIC_SECRET_NAMES.some(pattern => pattern.test(base))) return false
  return SECRET_BASENAMES.some(pattern => pattern.test(base))
}

/** The credential-looking subset of `names`, de-duplicated and sorted. */
function secretPaths(names) {
  const found = new Set()
  for (const name of names ?? []) {
    if (isSecretBasename(name)) found.add(relativeKey(name))
  }
  return [...found].sort()
}

/**
 * Resolve a symbolic link and report whether its target stays inside the
 * checkout.
 *
 * `stat` follows links, so a declared path could be an absolute link to
 * anywhere on disk and the force-add that follows would commit the link into
 * the main tree — reading, and later shipping, a file the plan never owned.
 * A link whose target resolves outside the checkout is therefore skipped and
 * named in `detail`; one that stays inside is kept, because git tracks a link
 * as a file.
 *
 * @param {string} dir - worker checkout.
 * @param {string} target - absolute path of the link.
 * @returns {Promise<{ ok: boolean, reason: string | null }>}
 */
async function linkInside(dir, target) {
  let real
  try {
    real = await fsp.realpath(target)
  } catch {
    return { ok: false, reason: 'broken symbolic link' }
  }
  if (!within(dir, real)) return { ok: false, reason: 'symbolic link points outside the checkout' }
  return { ok: true, reason: null }
}

/**
 * Declared artifact paths that exist inside one checkout.
 *
 * The plan's own declaration is the only list of what a run promised, so it is
 * also the only way to see an artifact git cannot: a path under an ignored
 * directory never appears in `git status`, and a checkout that looks clean is
 * deleted with the file still inside it. Paths are resolved against the
 * checkout and refused when they escape it, so a plan cannot use a declaration
 * to make this function read the rest of the disk.
 *
 * A declared directory is walked: plans name things like `dist/bundle`, and
 * silently skipping it put the worktree back in the "clean, so delete it" path
 * that this function exists to prevent. Symbolic links are judged by target,
 * and everything that was skipped is returned so the caller can say why.
 *
 * @param {string} dir - worker checkout.
 * @param {Array<string | { path?: string }>} artifacts - declared deliverables.
 * @returns {Promise<{ files: string[], skipped: string[] }>} checkout-relative
 *   POSIX paths that exist, plus the declared paths that were refused and why.
 */
async function declaredFilesIn(dir, artifacts) {
  const files = []
  const skipped = []
  const add = rel => {
    const key = relativeKey(rel)
    if (!key) return
    if (isSecretBasename(key)) {
      // Deliberately no "kept out" claim: a worker that commits its own changes
      // can already have the file on the branch, and this message was read as a
      // promise that the merge could not carry it.
      skipped.push(`${key} (looks like a credential file; not force-added by this harvest)`)
      return
    }
    if (!files.includes(key)) files.push(key)
  }
  const walk = async (target, prefix, depth) => {
    if (files.length >= DECLARED_WALK_LIMIT) return
    if (depth > DECLARED_WALK_DEPTH) {
      skipped.push(`${prefix} (directory nesting is deeper than ${DECLARED_WALK_DEPTH})`)
      return
    }
    let listing
    try {
      listing = await fsp.readdir(target, { withFileTypes: true })
    } catch (error) {
      skipped.push(`${prefix} (cannot read the directory: ${error?.code ?? error})`)
      return
    }
    listing.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of listing) {
      if (files.length >= DECLARED_WALK_LIMIT) {
        skipped.push(`${prefix} (more than ${DECLARED_WALK_LIMIT} files; the rest were not included)`)
        return
      }
      const child = path.join(target, entry.name)
      const childRel = prefix ? `${prefix}/${entry.name}` : entry.name
      const stats = await fsp.lstat(child).catch(() => null)
      if (!stats) continue
      if (stats.isSymbolicLink()) {
        const verdict = await linkInside(dir, child)
        if (!verdict.ok) {
          skipped.push(`${childRel} (${verdict.reason})`)
          continue
        }
        const real = await fsp.stat(child).catch(() => null)
        if (real?.isDirectory()) {
          // Walking through a link would produce paths git refuses to add
          // ("beyond a symbolic link"); the link itself is not the artifact.
          skipped.push(`${childRel} (symbolic link to a directory inside the checkout was not followed)`)
          continue
        }
        add(childRel)
        continue
      }
      if (stats.isDirectory()) {
        await walk(child, childRel, depth + 1)
        continue
      }
      if (stats.isFile()) add(childRel)
    }
  }
  for (const entry of Array.isArray(artifacts) ? artifacts : []) {
    const raw = typeof entry === 'string' ? entry : entry?.path
    if (typeof raw !== 'string' || !raw.trim()) continue
    const resolved = path.resolve(dir, raw)
    if (!within(dir, resolved)) {
      skipped.push(`${raw} (outside the checkout)`)
      continue
    }
    const rel = relativeKey(path.relative(dir, resolved))
    if (!rel) {
      // `.` or the checkout root: walking it would sweep every file (including
      // ignored build output and credentials) into the branch. A plan must name
      // what it produces.
      skipped.push(`${raw} (declares the whole checkout; name the files or a subdirectory)`)
      continue
    }
    const stats = await fsp.lstat(resolved).catch(() => null)
    if (!stats) continue
    if (stats.isSymbolicLink()) {
      const verdict = await linkInside(dir, resolved)
      if (!verdict.ok) {
        skipped.push(`${rel} (${verdict.reason})`)
        continue
      }
      add(rel)
      continue
    }
    if (stats.isDirectory()) {
      await walk(resolved, rel, 0)
      continue
    }
    if (!stats.isFile()) {
      skipped.push(`${rel} (not a regular file)`)
      continue
    }
    add(rel)
  }
  return { files, skipped }
}

/** True when a failed git call lost a race for a lock instead of failing. */
function looksLikeLockRace(result) {
  return /index\.lock|locked|another git process|Unable to create|already exists|cannot lock/i
    .test(`${result.stderr} ${result.stdout}`)
}

/**
 * Build a workspace manager bound to one repository.
 *
 * @param {object} options - manager settings.
 * @param {string} [options.root] - worktree pool, relative to the anchor
 *   (default `.superagent/worktrees`) so the host sandbox covers it; an absolute
 *   path is used as-is and is only correct inside the sandbox boundary.
 * @param {string} options.baseDir - the main checkout workers are isolated from.
 * @param {string} [options.boundary] - the host sandbox's writable root, i.e.
 *   the session cwd. Defaults to `baseDir`.
 * @param {string | null} [options.branchPrefix] - branch namespace for workers.
 * @param {(message: string) => void} [options.log] - diagnostics sink.
 * @param {(ms: number) => Promise<void>} [options.sleep] - backoff, injectable.
 * @param {Function} [options.exec] - command runner, injectable for tests.
 * @param {number} [options.maxBuffer] - per-call git output cap (default 8 MiB);
 *   tests shrink it so an output overflow can be exercised with a small fixture.
 */
export function createWorkspaceManager({
  root = path.join('.superagent', 'worktrees'),
  baseDir,
  boundary = baseDir,
  branchPrefix = 'superagent',
  log = () => {},
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  exec = execFileAsync,
  maxBuffer = 8 * 1024 * 1024,
}) {
  // Two workers starting at the same moment both call `prepare`, and git's
  // own worktree bookkeeping is not safe under concurrent writers. A promise
  // chain costs nothing here (prepare is one fast command) and removes a
  // flake that retries alone would only make rarer.
  let prepareChain = Promise.resolve()
  let probed = null
  let resolvedRoot = null

  const run = (cwd, args) => git(cwd, args, { exec, maxBuffer })

  /**
   * Which of `paths` git already tracks in `cwd`.
   *
   * The question "is this artifact on disk only, or is it committed?" decides
   * whether a checkout may be released: a file the index knows is already in a
   * commit, while an untracked one exists nowhere else.
   *
   * @param {string} cwd - checkout to ask.
   * @param {string[]} paths - checkout-relative paths.
   * @returns {Promise<{ ok: boolean, tracked: Set<string>, reason: string | null }>}
   */
  async function trackedInIndex(cwd, paths) {
    if (paths.length === 0) return { ok: true, tracked: new Set(), reason: null }
    const listed = await run(cwd, ['ls-files', '-z', '--', ...paths])
    if (!listed.ok) {
      return { ok: false, tracked: new Set(), reason: `cannot read the tracked files: ${firstLine(listed.stderr)}` }
    }
    return {
      ok: true,
      tracked: new Set(listed.stdout.split('\0').filter(Boolean).map(relativeKey)),
      reason: null,
    }
  }

  /**
   * Read one checkout's `git status`, with the output-cap hint attached.
   *
   * Kept for the two callers that still need every path — the auto policy's
   * `status()` and the release gate — and deliberately not used by `mergeAll`,
   * where a whole-checkout read is what turned every merge into an empty
   * "skipped" when the repository root held a large untracked tree.
   *
   * @param {string} cwd - checkout to read.
   * @param {string[]} flags - `--ignored`, `-unormal`, ...
   * @param {string} label - how the caller names that checkout in the error.
   * @returns {Promise<{ ok: boolean, entries: Array<object>, reason: string | null }>}
   */
  async function readStatus(cwd, flags, label) {
    const result = await run(cwd, ['status', '--porcelain', '-z', ...flags])
    if (!result.ok) {
      return {
        ok: false,
        entries: [],
        reason: `cannot read ${label}: ${firstLine(result.stderr)}${outputCapHint(result, maxBuffer)}`,
      }
    }
    return { ok: true, entries: parseStatusZ(result.stdout), reason: null }
  }

  /**
   * Which of `paths` the main checkout's HEAD already tracks.
   *
   * Used when a branch is already an ancestor of HEAD: its files are in HEAD,
   * so only a declared path that HEAD does not carry is a reason to keep the
   * checkout.
   *
   * @param {string[]} paths - repository-relative paths.
   * @returns {Promise<{ ok: boolean, tracked: Set<string>, reason: string | null }>}
   */
  async function trackedAtHead(paths) {
    if (paths.length === 0) return { ok: true, tracked: new Set(), reason: null }
    const listed = await run(baseDir, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...paths])
    if (!listed.ok) {
      return { ok: false, tracked: new Set(), reason: `cannot read the files of HEAD: ${firstLine(listed.stderr)}` }
    }
    return {
      ok: true,
      tracked: new Set(splitZ(listed.stdout).map(relativeKey)),
      reason: null,
    }
  }

  /**
   * Whether a branch carries commits the main checkout does not have.
   *
   * A worker that commits its own work leaves a clean checkout. Reading only
   * `git status` called that "no changes" and released the worktree, leaving
   * the branch orphaned and the files nowhere the user looks. Counting the
   * commits reachable from the branch but not from the main HEAD answers the
   * question the checkout was being asked to answer.
   *
   * @param {string} dir - worker checkout.
   * @returns {Promise<{ ok: boolean, ahead: boolean, files: string[], commit: string | null, reason: string | null }>}
   */
  async function branchAhead(dir) {
    const head = await run(baseDir, ['rev-parse', '--verify', 'HEAD'])
    if (!head.ok) {
      return {
        ok: false, ahead: false, files: [], commit: null,
        reason: `cannot read the main checkout HEAD: ${firstLine(head.stderr)}`,
      }
    }
    const baseHead = head.stdout.trim()
    const counted = await run(dir, ['rev-list', '--count', 'HEAD', '--not', baseHead])
    if (!counted.ok) {
      return {
        ok: false, ahead: false, files: [], commit: null,
        reason: `cannot compare the branch with the main checkout: ${firstLine(counted.stderr)}`,
      }
    }
    if ((Number(counted.stdout.trim()) || 0) === 0) {
      return { ok: true, ahead: false, files: [], commit: null, reason: null }
    }
    const diff = await run(dir, ['diff', '--name-only', '-z', '--no-renames', `${baseHead}...HEAD`])
    if (!diff.ok) {
      return {
        ok: false, ahead: true, files: [], commit: null,
        reason: `cannot list the files the branch commits: ${firstLine(diff.stderr)}`,
      }
    }
    const sha = await run(dir, ['rev-parse', '--short', 'HEAD'])
    return {
      ok: true,
      ahead: true,
      files: splitZ(diff.stdout),
      commit: sha.ok ? sha.stdout.trim() : null,
      reason: null,
    }
  }

  /**
   * Declared paths this checkout is the only copy of.
   *
   * `release` is handed the plan's declaration so a file it already delivered is
   * not mistaken for debris. "Delivered" is checked, never assumed: a declared
   * path the checkout's index already tracks is staged for a branch commit, and
   * one whose bytes already sit in the main checkout was copied out. Anything
   * else lives only here, and deleting the checkout would delete the only copy —
   * the exact loss the release gate exists to prevent. The check is here, not
   * only in the caller, so a harvest that failed to see an ignored file cannot
   * hand `release` the very path it is about to delete.
   *
   * The main checkout is the repository toplevel (`probe().base`), never
   * `baseDir`: a session opened in a repository subdirectory — the default for a
   * monorepo — would compare every declared artifact against the wrong directory
   * and keep the worktree forever.
   *
   * @param {string} dir - worker checkout.
   * @param {string[]} keys - declared checkout-relative paths.
   * @param {string | null} [base] - main checkout root; defaults to the probed toplevel.
   * @returns {Promise<string[]>} declared paths that no index entry and no copy keeps.
   */
  async function undeliveredDeclared(dir, keys, base = null) {
    if (keys.length === 0) return []
    const present = []
    for (const key of keys) {
      const stats = await fsp.lstat(path.join(dir, key)).catch(() => null)
      if (stats) present.push(key)
    }
    if (present.length === 0) return []
    const tracked = await trackedInIndex(dir, present)
    // An unreadable index is not evidence of delivery; keep the checkout.
    if (!tracked.ok) return present
    const candidates = present.filter(key => !tracked.tracked.has(key))
    if (candidates.length === 0) return []
    const root = base ?? (await probe().catch(() => ({ base: null }))).base
    // Without a readable main checkout there is nothing to compare against, so
    // every candidate is treated as the only copy.
    if (!root) return candidates
    const inBase = []
    for (const key of candidates) {
      // lstat, not stat: a symlink is compared as its target string by git.
      const stats = await fsp.lstat(path.join(root, key)).catch(() => null)
      if (stats?.isFile() || stats?.isSymbolicLink()) inBase.push(key)
    }
    const same = new Set()
    for (const slice of batches(inBase)) {
      const local = await run(root, ['hash-object', '--', ...slice])
      const mirror = await run(dir, ['hash-object', '--', ...slice])
      if (!local.ok || !mirror.ok) continue
      const left = local.stdout.split('\n')
      const right = mirror.stdout.split('\n')
      slice.forEach((key, index) => {
        if (left[index] && left[index] === right[index]) same.add(key)
      })
    }
    // A path missing from the main checkout, or one whose bytes differ, is only
    // here.
    return candidates.filter(key => !same.has(key))
  }

  /**
   * What a checkout still holds that no commit would keep.
   *
   * `git status --ignored` is used rather than the plain status because an
   * ignored file is exactly what would be deleted silently. A declared artifact
   * is excluded only when it is already delivered (tracked in this checkout's
   * index, or identical in the main checkout); a declared file that exists only
   * in this checkout is a leftover and keeps it.
   *
   * @param {string} dir - worker checkout.
   * @param {string[]} declared - declared checkout-relative paths.
   * @param {string | null} [base] - main checkout root, for the delivered check.
   * @returns {Promise<{ ok: boolean, files: string[], reason: string | null }>}
   */
  async function uncommittedLeftovers(dir, declared, base = null) {
    // Fail-safe: this still reads the whole checkout (`--ignored -uall`) because
    // releasing a worktree deletes whatever only it holds. An output-cap failure
    // keeps the checkout and says why; it never becomes "nothing left".
    let status = await readStatus(dir, ['--ignored', '-uall'], 'the worker checkout before releasing it')
    if (!status.ok) {
      // The listing overflowed, which is a size problem and not a clean
      // checkout. Ask again in `matching` mode, where an ignored directory is
      // one entry: the checkout is kept exactly as before, but the reason names
      // the directories instead of quoting a byte limit the user cannot act on.
      const collapsed = await readStatus(dir, ['--ignored=matching'], 'the worker checkout before releasing it')
      if (!collapsed.ok) return { ok: false, files: [], reason: status.reason }
      status = collapsed
    }
    const keys = declared.map(relativeKey)
    const named = key => keys.some(entry => key === entry || key.startsWith(`${entry}/`))
    const files = status.entries
      .map(entry => relativeKey(entry.path))
      .filter(key => key && !named(key))
    const undelivered = await undeliveredDeclared(dir, keys, base)
    return { ok: true, files: [...new Set([...files, ...undelivered])], reason: null }
  }

  /**
   * Declared artifacts that exist on disk but are tracked by no index entry in
   * the checkout.
   *
   * The release gate needs this answer, and only the checkout can give it: a
   * declared file HEAD already tracks is safe to remove with the checkout,
   * while an exact copy that lives only here is not.
   *
   * @param {{ dir: string, artifacts?: Array<string | { path?: string }>, base?: string | null }} spec - checkout and declaration.
   * @returns {Promise<{ ok: boolean, files: string[], skipped: string[], reason?: string }>}
   */
  async function uncommittedArtifacts({ dir, artifacts = [] }) {
    const present = await declaredFilesIn(dir, artifacts)
    if (present.files.length === 0) return { ok: true, files: [], skipped: present.skipped }
    const tracked = await trackedInIndex(dir, present.files)
    if (!tracked.ok) {
      return {
        ok: false, files: present.files, skipped: present.skipped,
        reason: `cannot tell which declared artifact(s) are already committed: ${tracked.reason}; the worktree was kept`,
      }
    }
    return {
      ok: true,
      files: present.files.filter(file => !tracked.tracked.has(file)),
      skipped: present.skipped,
    }
  }

  async function assertSafeWorktreePath(target) {
    const resolved = path.resolve(target)
    const realBoundary = await fsp.realpath(boundary)
    const realTarget = await realpathAllowMissing(resolved)
    if (!within(realBoundary, realTarget)) throw new Error('the worktree path is outside the sandbox boundary')
    let cursor = resolved
    for (;;) {
      const stat = await fsp.lstat(cursor).catch(error => {
        if (error?.code === 'ENOENT') return null
        throw error
      })
      if (stat?.isSymbolicLink()) throw new Error('the worktree path contains a symbolic link')
      const parent = path.dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }

  /**
   * Decide once whether this directory can host worker worktrees.
   *
   * Only a usable answer is cached: a failure is cheap to re-check, and caching
   * it would keep reporting yesterday's missing repository after the user fixed
   * it in the same host process.
   *
   * @returns {Promise<{ ok: boolean, base: string, baseDir: string, root: string | null, reason: string | null }>}
   */
  async function probe() {
    if (probed) return probed
    const unavailable = reason => ({ ok: false, base: null, baseDir, root: null, reason })
    if (typeof baseDir !== 'string' || !baseDir.trim()) {
      return unavailable('no workspace directory is configured (open the session inside the repository, or set workspaceRoot with workspaceBase: \'config\')')
    }
    let inside
    try {
      inside = await run(baseDir, ['rev-parse', '--is-inside-work-tree'])
    } catch (error) {
      return unavailable(error?.message ?? String(error))
    }
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return unavailable(`${baseDir} is not a git working tree, so a per-worker worktree cannot be created (open the session inside a git repository, or set workspaceRoot with workspaceBase: 'config')`)
    }
    const toplevel = await run(baseDir, ['rev-parse', '--show-toplevel'])
    if (!toplevel.ok) {
      return unavailable(`cannot resolve the repository root of ${baseDir}: ${firstLine(toplevel.stderr)}`)
    }
    const base = toplevel.stdout.trim() || baseDir
    // `worktree add` checks out a commit; a repository with no commit has none.
    const head = await run(base, ['rev-parse', '--verify', 'HEAD'])
    if (!head.ok) {
      return unavailable(`the repository at ${base} has no commit yet, so there is no revision to branch a worker from`)
    }
    // The pool must live inside the host sandbox boundary, or every worker
    // write is denied. Prefer the repository itself when the boundary contains
    // it; otherwise the boundary directory is the only writable choice, and a
    // git worktree is legal outside its repository.
    const anchor = within(boundary, base) ? base : path.resolve(boundary)
    const pool = path.isAbsolute(root) ? path.resolve(root) : path.join(anchor, root)
    try {
      await assertSafeWorktreePath(pool)
      await fsp.mkdir(pool, { recursive: true })
      await assertSafeWorktreePath(pool)
      // The ignore file here keeps a worker's checkout out of the user's next
      // `git add -A` and out of the `git status` gate that holds the merge.
      const ignore = path.join(pool, '.gitignore')
      await fsp.writeFile(ignore, '*\n', { flag: 'wx' }).catch(error => {
        if (error?.code !== 'EEXIST') throw error
      })
    } catch (error) {
      return unavailable(`cannot create the worktree root ${pool}: ${error?.message ?? error}`)
    }
    resolvedRoot = pool
    probed = { ok: true, base, baseDir: base, root: pool, reason: null }
    return probed
  }

  /**
   * Checkouts git already has, so a resume reuses its worktree. The branch is
   * read too: a run recorded before the pool moved inside the repository still
   * owns its branch at the old path, and a resume must land in that checkout
   * instead of failing on a branch git already has checked out.
   *
   * @returns {Promise<Array<{ path: string, key: string, branch: string | null }>>}
   */
  async function registeredWorktrees() {
    const listed = await run(baseDir, ['worktree', 'list', '--porcelain'])
    if (!listed.ok) return []
    const trees = []
    let current = null
    for (const line of listed.stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        const dir = line.slice('worktree '.length).trim()
        current = { path: dir, key: samePath(dir), branch: null }
        trees.push(current)
      } else if (current && line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
      }
    }
    return trees
  }

  /**
   * Create (or reuse) one worker's isolated checkout.
   *
   * @param {{ runId: string, index: number, title?: string }} spec - worker identity.
   * @returns {Promise<{ ok: boolean, dir: string, branch: string, base: string, reused: boolean, reason: string | null }>}
   */
  function prepare({ runId, index }) {
    const task = prepareChain.then(() => prepareNow({ runId, index }))
    prepareChain = task.catch(() => {})
    return task
  }

  async function prepareNow({ runId, index }) {
    const verdict = await probe()
    if (!verdict.ok) {
      return { ok: false, dir: null, branch: null, base: verdict.baseDir ?? null, reused: false, reason: verdict.reason }
    }
    const dir = path.join(verdict.root, runId, `w${index}`)
    const branch = `${branchPrefix}/${runId}-w${index}`
    try {
      await assertSafeWorktreePath(dir)
    } catch (error) {
      return { ok: false, dir, branch, base: verdict.base, reused: false, reason: error?.message ?? String(error) }
    }
    const existing = await registeredWorktrees()
    if (existing.some(tree => tree.key === samePath(dir))) {
      // A resumed run must not throw away what an earlier attempt wrote.
      return { ok: true, dir, branch, base: verdict.base, reused: true, reason: null }
    }
    const elsewhere = existing.find(tree => tree.branch === branch)
    if (elsewhere) {
      try {
        await assertSafeWorktreePath(elsewhere.path)
      } catch (error) {
        return { ok: false, dir: elsewhere.path, branch, base: verdict.base, reused: false, reason: error?.message ?? String(error) }
      }
      // Same branch, different pool: keep the checkout that owns it.
      return { ok: true, dir: elsewhere.path, branch, base: verdict.base, reused: true, reason: null }
    }
    let last = null
    for (let attempt = 1; attempt <= LOCK_ATTEMPTS; attempt++) {
      const added = await run(verdict.base, ['worktree', 'add', '-b', branch, dir, 'HEAD'])
      if (added.ok) {
        try {
          await assertSafeWorktreePath(dir)
        } catch (error) {
          return { ok: false, dir, branch, base: verdict.base, reused: false, reason: error?.message ?? String(error) }
        }
        return { ok: true, dir, branch, base: verdict.base, reused: false, reason: null }
      }
      last = added
      if (!looksLikeLockRace(added) || attempt === LOCK_ATTEMPTS) break
      log(`worktree add for subtask ${index} lost a git lock race (attempt ${attempt}); retrying`)
      await sleep(LOCK_BACKOFF_MS * attempt)
    }
    const branchExists = await run(verdict.base, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    if (branchExists.ok && /already exists/.test(last?.stderr ?? '')) {
      // The branch survived an earlier run but its directory is gone: re-attach
      // it instead of refusing to isolate this worker at all.
      const attached = await run(verdict.base, ['worktree', 'add', dir, branch])
      if (attached.ok) {
        try {
          await assertSafeWorktreePath(dir)
        } catch (error) {
          return { ok: false, dir, branch, base: verdict.base, reused: true, reason: error?.message ?? String(error) }
        }
        return { ok: true, dir, branch, base: verdict.base, reused: true, reason: null }
      }
      last = attached
    }
    return {
      ok: false,
      dir,
      branch,
      base: verdict.base,
      reused: false,
      reason: `cannot create a worktree for worker ${index}: ${firstLine(last?.stderr) || 'git worktree add failed'}`,
    }
  }

  /**
   * Commit what a worker left in its checkout so the branch holds the work.
   *
   * Workers are not asked to commit: a model that forgets would otherwise lose
   * its work. Hooks are skipped so a repository's pre-commit hook cannot block
   * the merge-back (or rewrite files behind the worker's back).
   *
   * `git status` is not the whole truth. A declared artifact under an ignored
   * directory (`dist/`, `build/`, a generated report) is invisible to it, and a
   * worker that did exactly what the plan asked would look like one that wrote
   * nothing — its checkout then got deleted with the file in it. The declared
   * paths are therefore checked on disk and force-added, so the artifact
   * reaches the branch and the merge. The cost is stated in `detail`: a file
   * that used to be ignored becomes a tracked file.
   *
   * A clean checkout is not an empty branch either. A worker that commits its
   * own work leaves nothing in `git status`, so when staging produces nothing
   * the branch itself is asked whether it is ahead of the main HEAD. A branch
   * that is ahead is `committed`, not `no-changes`, and the merge path picks it
   * up like any other.
   *
   * @param {{ dir: string, branch: string, index: number, title?: string,
   *   artifacts?: Array<string | { path?: string }> }} spec - worker workspace
   *   and the deliverable paths its plan declared.
   * @returns {Promise<{ status: 'committed'|'no-changes'|'failed', files: string[], commit: string | null, detail: string | null, declared: string[], declaredPresent: number }>}
   */
  async function harvest({ dir, branch, index, title = '', artifacts = [] }) {
    const status = await run(dir, ['status', '--porcelain', '-z', '-uall'])
    if (!status.ok) {
      return {
        status: 'failed', files: [], commit: null,
        detail: `cannot read the worker checkout: ${firstLine(status.stderr)}`,
        declared: [], declaredPresent: 0,
      }
    }
    const changed = new Set(parseStatusZ(status.stdout).map(entry => relativeKey(entry.path)))
    const declared = await declaredFilesIn(dir, artifacts)
    for (const file of declared.files) changed.add(file)
    const notes = []
    if (declared.skipped.length > 0) {
      notes.push(`declared path(s) not included: ${declared.skipped.join('; ')}`)
    }
    /**
     * A checkout with nothing staged can still be a branch with commits. Only
     * "the branch is not ahead" may become `no-changes`; a failure to read the
     * branch must not, because `no-changes` is what releases the checkout.
     */
    const alreadyCommitted = async () => {
      const ahead = await branchAhead(dir)
      if (!ahead.ok) {
        return {
          status: 'failed', files: [], commit: null,
          detail: `${ahead.reason}; the checkout was not reported as empty`,
          declared: declared.files, declaredPresent: 0,
        }
      }
      if (!ahead.ahead) return null
      // The worker's own commit is never inspected by the staging filter above:
      // by the time harvest looks, `.env` is already a blob on the branch. Say
      // so here instead of repeating the "kept out" note, which described a
      // commit that never contained the file in the first place.
      const committedSecrets = secretPaths(ahead.files)
      return {
        status: 'committed',
        files: ahead.files,
        commit: ahead.commit,
        detail: [...notes,
          committedSecrets.length > 0
            ? `credential file(s) ${committedSecrets.join(', ')} were committed by the worker, so this harvest `
              + 'could not exclude them: merging the branch would copy them into the main checkout, and the '
              + 'merge step refuses it until they are removed from the branch'
            : 'the worker committed its own changes, so the branch already holds them; they merge like any other branch',
        ].join('; '),
        declared: declared.files,
        declaredPresent: declared.files.length,
      }
    }
    if (changed.size === 0) {
      const existing = await alreadyCommitted()
      if (existing) return existing
      return {
        status: 'no-changes', files: [], commit: null,
        detail: notes.join('; ') || null,
        declared: [], declaredPresent: 0,
      }
    }
    const files = [...changed]
    const staged = await run(dir, ['add', '-A'])
    if (!staged.ok) {
      return {
        status: 'failed', files, commit: null,
        detail: `cannot stage the worker changes: ${firstLine(staged.stderr)}`,
        declared: declared.files, declaredPresent: declared.files.length,
      }
    }
    const readStaged = async () => {
      const listed = await run(dir, ['diff', '--cached', '--name-only', '-z'])
      if (!listed.ok) return { ok: false, names: new Set(), reason: firstLine(listed.stderr) }
      return {
        ok: true,
        names: new Set(splitZ(listed.stdout).map(relativeKey)),
        reason: null,
      }
    }
    const before = await readStaged()
    if (!before.ok) {
      return {
        status: 'failed', files, commit: null,
        detail: `cannot read the staged changes: ${before.reason}`,
        declared: declared.files, declaredPresent: declared.files.length,
      }
    }
    // Only a declared file that this call actually staged was force-added: a
    // file that was already tracked and merely modified is staged by `-A`, and
    // saying it was forced would describe an action that never happened.
    let forced = []
    if (declared.files.length > 0) {
      // `-A` skips ignored paths by design, so the declared ones are forced.
      const added = await run(dir, ['add', '-f', '--', ...declared.files])
      if (!added.ok) {
        return {
          status: 'failed', files, commit: null,
          detail: `cannot stage the declared artifact(s) ${declared.files.join(', ')}: ${firstLine(added.stderr)}`,
          declared: declared.files, declaredPresent: declared.files.length,
        }
      }
      const after = await readStaged()
      if (!after.ok) {
        return {
          status: 'failed', files, commit: null,
          detail: `cannot read the staged changes: ${after.reason}`,
          declared: declared.files, declaredPresent: declared.files.length,
        }
      }
      forced = declared.files.filter(file => after.names.has(file) && !before.names.has(file))
      before.names = after.names
    }
    // `git add -A` stages a credential file when no ignore rule covers it, and
    // the force-add filter alone would only stop the declared path. Newly added
    // secret-named files are unstaged before the commit; a tracked one is left
    // alone, because its content is already in the repository and unstaging a
    // modification would silently drop the worker's edit.
    const secrets = secretPaths(before.names)
    if (secrets.length > 0) {
      const fresh = []
      for (const name of secrets) {
        const atHead = await run(dir, ['ls-tree', '--name-only', 'HEAD', '--', name])
        if (atHead.ok && !atHead.stdout.trim()) fresh.push(name)
      }
      if (fresh.length > 0) {
        const reset = await run(dir, ['reset', '-q', '--', ...fresh])
        if (!reset.ok) {
          return {
            status: 'failed', files, commit: null,
            detail: `cannot unstage the credential file(s) ${fresh.join(', ')}: ${firstLine(reset.stderr)}`,
            declared: declared.files, declaredPresent: declared.files.length,
          }
        }
        for (const name of fresh) before.names.delete(name)
        notes.push(`credential file(s) ${fresh.join(', ')} were staged by git add -A and kept out of this `
          + 'commit; they stay in the worktree, so it is kept')
      }
    }
    if (before.names.size === 0) {
      // A declared file that is already tracked and byte-identical stages
      // nothing. Calling that a commit would fail on "nothing to commit", so
      // the staged list decides — but the branch still might hold commits.
      const existing = await alreadyCommitted()
      if (existing) return existing
      return {
        status: 'no-changes', files: [], commit: null,
        detail: notes.join('; ') || null,
        declared: declared.files, declaredPresent: 0,
      }
    }
    const message = `superagent: worker ${index}${title ? ` — ${title}` : ''}`
    const committed = await run(dir, [
      '-c', 'user.name=dsh-superagent',
      '-c', 'user.email=superagent@localhost',
      'commit', '--no-verify', '-m', message,
    ])
    if (!committed.ok) {
      return {
        status: 'failed', files, commit: null,
        detail: `cannot commit the worker changes: ${firstLine(committed.stderr)}`,
        declared: declared.files, declaredPresent: declared.files.length,
      }
    }
    const sha = await run(dir, ['rev-parse', '--short', 'HEAD'])
    const details = []
    if (forced.length > 0) {
      details.push(`declared artifact(s) ${forced.join(', ')} were added with --force, so paths under an ignored `
        + 'directory are tracked files after this run')
    }
    details.push(...notes)
    return {
      status: 'committed',
      files,
      commit: sha.ok ? sha.stdout.trim() : null,
      detail: details.join('; ') || null,
      declared: declared.files,
      declaredPresent: declared.files.length,
    }
  }

  /**
   * Remove one worker checkout and, when its branch is already merged, the branch.
   *
   * Deleting a checkout deletes whatever only it holds, so the check happens
   * first and a checkout that still has uncommitted or ignored files is kept
   * and named instead. `declared` names the artifacts the plan asked for: one
   * that this checkout's index tracks or that is already identical in the main
   * checkout is not a reason to keep the checkout, while one that exists only
   * here is. `base` is the main checkout root; it defaults to the probed
   * repository toplevel, which is the merge target.
   *
   * @param {{ dir: string, branch?: string | null, declared?: string[], base?: string | null }} spec - checkout to remove.
   * @returns {Promise<{ released: boolean, files: string[], detail: string | null }>}
   */
  async function release({ dir, branch, declared = [], base = null }) {
    const leftovers = await uncommittedLeftovers(dir, declared, base)
    if (!leftovers.ok) {
      return { released: false, files: [], detail: `${leftovers.reason}; the worktree was kept` }
    }
    if (leftovers.files.length > 0) {
      const shown = leftovers.files.slice(0, 20)
      const more = leftovers.files.length - shown.length
      return {
        released: false,
        files: shown,
        detail: `the checkout still holds file(s) no commit would keep (${shown.join(', ')}`
          + `${more > 0 ? `, and ${more} more` : ''}), so it was kept instead of deleted`,
      }
    }
    await run(baseDir, ['worktree', 'remove', '--force', dir])
    if (branch) await run(baseDir, ['branch', '-d', branch])
    return { released: true, files: [], detail: null }
  }

  /**
   * Merge every harvested worker branch into the main checkout, one at a time.
   *
   * A conflict is never resolved by the plugin and never discarded: the merge is
   * aborted (so the main checkout is exactly as it was), the file list is
   * recorded, and the worker's branch and checkout are kept so the user can run
   * the printed `git merge` themselves. That is the difference between a visible
   * conflict and a lost subtask.
   *
   * @param {Array<{ index: number, title?: string, dir: string, branch: string,
   *   artifacts?: Array<string | { path?: string }> }>} workers - ready branches.
   * @returns {Promise<Array<object>>} one outcome per worker.
   */
  async function mergeAll(workers) {
    const outcomes = []
    if (workers.length === 0) return outcomes
    const verdict = await probe()
    if (!verdict.ok) {
      return workers.map(worker => ({
        index: worker.index,
        branch: worker.branch,
        dir: worker.dir,
        status: 'unavailable',
        files: [],
        detail: verdict.reason,
      }))
    }
    /**
     * Three outcomes, not two: the branch is already in HEAD, it genuinely
     * changes no file, or git could not say. Only the middle one may release
     * the checkout; a read failure used to look like "no changes" and the
     * worktree was deleted with the work still in it.
     */
    const changedPaths = async branch => {
      const ancestor = await run(verdict.base, ['merge-base', '--is-ancestor', branch, 'HEAD'])
      if (ancestor.ok) return { ok: true, paths: [], ancestor: true, reason: null }
      if (Number(ancestor.code) !== 1) {
        return {
          ok: false, paths: [], ancestor: false,
          reason: `cannot compare ${branch} with HEAD: ${firstLine(ancestor.stderr) || `git exited ${ancestor.code}`}`,
        }
      }
      const base = await run(verdict.base, ['merge-base', 'HEAD', branch])
      if (!base.ok) {
        return {
          ok: false, paths: [], ancestor: false,
          reason: `cannot find a merge base for ${branch}: ${firstLine(base.stderr)}`,
        }
      }
      const diff = await run(verdict.base, ['diff', '--name-only', '-z', '--no-renames', base.stdout.trim(), branch])
      if (!diff.ok) {
        return {
          ok: false, paths: [], ancestor: false,
          reason: `cannot list the files ${branch} changes: ${firstLine(diff.stderr)}`,
        }
      }
      return {
        ok: true,
        paths: splitZ(diff.stdout),
        ancestor: false,
        reason: null,
      }
    }
    const sameBlob = async (branch, file) => {
      const local = await run(verdict.base, ['hash-object', '--', file])
      const remote = await run(verdict.base, ['rev-parse', `${branch}:${relativeKey(file)}`])
      return local.ok && remote.ok && local.stdout.trim() === remote.stdout.trim()
    }

    /**
     * What the main checkout already holds at the paths this branch changes.
     *
     * The guard used to read the whole checkout with `git status -z -unormal`.
     * `-unormal` collapses an untracked *directory*, never the repository root:
     * 52,000 long-named generated files sitting directly in the root printed
     * 9,048,000 bytes, overflowed the output cap and turned every merge into an
     * empty "skipped" — a run that could never leave `partial`. Asking about the
     * branch's own paths bounds the work by the size of the diff instead of the
     * size of the tree:
     *
     * - nothing on disk at that path: there is nothing to overwrite, so `git
     *   merge` is left to create it (or to refuse, and say so);
     * - a path HEAD tracks and this checkout has not touched: git's own merge
     *   updates it, and its conflict detection reports the rest;
     * - a tracked path with a local edit: the user's work, so the branch is held
     *   back exactly as before;
     * - anything else is untracked. An ignored file is untracked too, and it is
     *   the case git itself will not stop for: `git status` hides it and `git
     *   merge` overwrites it with exit code 0. Both are decided by content —
     *   same bytes can be backed up and recreated, different bytes hold the
     *   branch back.
     *
     * @param {string[]} keys - repository-relative paths from the branch diff.
     * @param {string} branch - the worker branch the bytes are compared with.
     * @returns {Promise<{ ok: boolean, unsafe: string[], removable: string[],
     *   ignored: string[], reason: string | null }>}
     */
    const localOverlaps = async (keys, branch) => {
      const present = []
      const links = new Set()
      for (const key of keys) {
        // lstat, not stat: a symlink is stored by git as its target string, and
        // following the link would compare the bytes of the wrong file.
        const stats = await fsp.lstat(path.join(verdict.base, key)).catch(() => null)
        if (!stats) continue
        // A directory where the branch has a file is not this guard's business:
        // `git merge` refuses it, and the failure keeps the checkout.
        if (!(stats.isFile() || stats.isSymbolicLink())) continue
        present.push(key)
        if (stats.isSymbolicLink()) links.add(key)
      }

      // Local state is read for every path the branch changes, not only the ones
      // still on disk. `git diff HEAD` covers the working tree (edits and
      // deletions) and `git diff --cached HEAD` covers the index, which the
      // working-tree diff cannot see: a file staged for deletion, or staged and
      // then restored in the tree, looked clean and turned a skippable overlap
      // into a raw `git merge` failure with the user's work still in the
      // checkout. Both commands are path-limited, so a huge untracked tree is
      // never listed.
      const dirty = new Set()
      for (const slice of batches(keys)) {
        for (const flags of [['HEAD'], ['--cached', 'HEAD']]) {
          const diff = await run(verdict.base, ['diff', '--name-only', '-z', ...flags, '--', ...slice])
          if (!diff.ok) {
            return {
              ok: false, unsafe: [], removable: [], ignored: [],
              reason: `cannot compare the main checkout with HEAD: ${firstLine(diff.stderr)}`,
            }
          }
          for (const file of splitZ(diff.stdout)) dirty.add(relativeKey(file))
        }
      }

      const tracked = new Set()
      for (const slice of batches(present)) {
        const listed = await run(verdict.base, ['ls-files', '-z', '--', ...slice])
        if (!listed.ok) {
          return {
            ok: false, unsafe: [], removable: [], ignored: [],
            reason: `cannot read the tracked files of the main checkout: ${firstLine(listed.stderr)}`,
          }
        }
        for (const file of splitZ(listed.stdout)) tracked.add(relativeKey(file))
      }

      const onDisk = new Set(present)
      const unsafe = []
      const removable = []
      const ignored = []
      for (const key of keys) {
        // A path the checkout still knows but no longer has on disk is a local
        // (or already staged) deletion. Merging would bring the file back over
        // that intent, so it is held back like any other local change.
        if (dirty.has(key)) {
          unsafe.push(key)
          continue
        }
        if (!onDisk.has(key) || tracked.has(key)) {
          // Nothing on disk, or a clean tracked copy the merge may update: git's
          // own merge (and its conflict detection) decides.
          continue
        }
        if (links.has(key)) {
          // A symlink cannot be backed up and recreated byte for byte — reading
          // it follows the link and writing the bytes back would leave a regular
          // file behind if the merge failed — so it is never treated as run-owned
          // output.
          unsafe.push(key)
          continue
        }
        // `check-ignore` only names the ignored ones for the message and proves
        // the rules were readable: 0 is ignored, 1 is not, anything else is a
        // failure, and guessing there would merge over a file the guard could
        // not classify.
        const checked = await run(verdict.base, ['check-ignore', '-q', '--', key])
        if (checked.ok) ignored.push(key)
        else if (Number(checked.code) !== 1) {
          return {
            ok: false, unsafe: [], removable: [], ignored: [],
            reason: `cannot tell whether ${key} is ignored in the main checkout: ${firstLine(checked.stderr)}`,
          }
        }
        if (await sameBlob(branch, key)) removable.push(key)
        else unsafe.push(key)
      }
      return { ok: true, unsafe, removable, ignored, reason: null }
    }

    for (const worker of workers) {
      const comparison = await changedPaths(worker.branch)
      if (!comparison.ok) {
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: worker.dir,
          status: 'skipped',
          files: [],
          detail: `${comparison.reason}; the branch and worktree were kept`,
        })
        continue
      }
      const changed = new Set(comparison.paths.map(relativeKey))
      // A worker that commits its own changes never passes through the harvest
      // staging filter, so the branch itself is the only place its credentials
      // would show up. Merging is refused rather than reported: `git merge`
      // would copy `.env` into the main checkout, and a note afterwards cannot
      // take a secret back out of a commit.
      //
      // Only a path HEAD does not already track is new information: a `.env`
      // that is already committed leaks nothing by being merged, and refusing
      // its deletion would block the cleanup that removes it from history next.
      const branchSecrets = []
      for (const name of secretPaths(changed)) {
        const atHead = await run(verdict.base, ['ls-tree', '--name-only', 'HEAD', '--', name])
        if (!atHead.ok || !atHead.stdout.trim()) branchSecrets.push(name)
      }
      if (branchSecrets.length > 0) {
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: worker.dir,
          status: 'blocked-credentials',
          files: branchSecrets,
          detail: `the branch commits credential file(s) ${branchSecrets.join(', ')}, and merging it would copy `
            + 'secrets into the main checkout; remove them from the branch first (git rm --cached <file> and '
            + 'commit) or confirm they are safe before merging by hand. The branch and worktree were kept',
        })
        continue
      }
      if (changed.size === 0) {
        // The branch carries nothing of its own. That is still not permission
        // to delete the checkout: a declared artifact git ignores lives only
        // here, and releasing would take it away with the directory. Artifacts
        // that HEAD already tracks are not such a case — they exist in the main
        // checkout, so the checkout is only debris and is dropped.
        const present = await declaredFilesIn(worker.dir, worker.artifacts)
        const atHead = present.files.length > 0
          ? await trackedAtHead(present.files)
          : { ok: true, tracked: new Set(), reason: null }
        if (!atHead.ok) {
          outcomes.push({
            index: worker.index,
            branch: worker.branch,
            dir: worker.dir,
            status: 'skipped',
            files: present.files,
            detail: `${atHead.reason}; the worktree was kept`,
          })
          continue
        }
        const onlyHere = present.files.filter(file => !atHead.tracked.has(file))
        // A file the user already copied out of the worktree is delivered, even
        // though no commit contains it. Comparing bytes is what lets a resume
        // finish: without it, a kept row stayed kept forever and the run could
        // never leave `partial`.
        const pending = []
        for (const file of onlyHere) {
          const local = await run(verdict.base, ['hash-object', '--', file])
          const mirror = await run(worker.dir, ['hash-object', '--', file])
          if (local.ok && mirror.ok && local.stdout.trim() === mirror.stdout.trim()) continue
          pending.push(file)
        }
        if (pending.length > 0) {
          outcomes.push({
            index: worker.index,
            branch: worker.branch,
            dir: worker.dir,
            status: 'kept-artifacts',
            files: pending,
            detail: comparison.ancestor
              ? `${worker.branch} is already merged into HEAD, but the checkout still holds the declared artifact(s) `
                + `${pending.join(', ')}, which no commit contains; it was kept instead of released`
              : `the branch changes no file, but the checkout still holds the declared artifact(s) `
                + `${pending.join(', ')}, which no commit contains; it was kept instead of released`,
          })
          continue
        }
        const released = await release({ dir: worker.dir, branch: worker.branch, declared: present.files })
        if (!released.released) {
          // The branch delivered everything it promised; what is left in the
          // checkout is undeclared debris (a build cache, a dependency tree).
          // That is not an undelivered artifact, so it gets its own status and
          // a separate explanation instead of a copy instruction.
          outcomes.push({
            index: worker.index,
            branch: worker.branch,
            dir: worker.dir,
            status: 'kept-leftovers',
            files: released.files,
            detail: released.detail,
          })
          continue
        }
        const why = comparison.ancestor
          ? `${worker.branch} is already merged into HEAD (its commits are ancestors), so nothing was left to merge`
          : 'the branch has commits of its own but they change no file'
        const settled = onlyHere.length > 0
          ? `; the declared artifact(s) ${onlyHere.join(', ')} are already identical in the main checkout`
          : ''
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: null,
          status: 'no-changes',
          files: [],
          detail: `${why}${settled}`,
        })
        continue
      }
      // Only files this branch also changes can be clobbered by the merge. A
      // dirty file elsewhere in the checkout is the user's work and does not
      // make this branch unsafe. The question is asked of these paths directly
      // (see `localOverlaps`), so a large untracked tree in the main checkout
      // can no longer fail the read that decides the merge.
      const overlap = await localOverlaps([...changed], worker.branch)
      if (!overlap.ok) {
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: worker.dir,
          status: 'skipped',
          files: [],
          detail: `${overlap.reason}; the branch and worktree were kept`,
        })
        continue
      }
      const unsafe = overlap.unsafe
      const removable = overlap.removable
      if (unsafe.length > 0) {
        // An ignored file is the confusing half: the main checkout looks clean
        // in `git status` because the rule hides it, so the message says so
        // instead of letting the user hunt for a file git is not showing.
        const hidden = overlap.ignored.filter(key => unsafe.includes(key))
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: worker.dir,
          status: 'skipped',
          files: unsafe,
          detail: `the main checkout has local (or ignored) files in ${unsafe.join(', ')}, so this branch was left `
            + 'unmerged; move, commit or stash them first. `git stash push -u` does not include ignored files, '
            + 'so use `git stash push -u --all` (or delete or relocate them), then merge the kept branch'
            + `${hidden.length > 0
              ? ` (${hidden.join(', ')} is ignored by .gitignore, so a plain git status does not show it)`
              : ''}`,
        })
        continue
      }
      const backups = []
      let backedUp = true
      for (const file of removable) {
        try {
          backups.push({ file, bytes: await fsp.readFile(path.join(verdict.base, file)) })
        } catch (error) {
          backedUp = false
          unsafe.push(file)
          log(`cannot back up ${file} before merging ${worker.branch}: ${error?.message ?? error}`)
          break
        }
      }
      if (!backedUp) {
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: worker.dir,
          status: 'skipped',
          files: unsafe,
          detail: 'a run-owned file could not be backed up, so the branch was left unmerged',
        })
        continue
      }
      // Deleting the run-owned copies is the last step before the merge, so a
      // failure here must not leave the checkout with some of them gone: whatever
      // was already removed is written back, and the branch is held back.
      const removed = []
      let removeError = null
      for (const backup of backups) {
        try {
          await fsp.rm(path.join(verdict.base, backup.file), { force: true })
          removed.push(backup)
        } catch (error) {
          removeError = error
          log(`cannot remove ${backup.file} before merging ${worker.branch}: ${error?.message ?? error}`)
          break
        }
      }
      if (removeError) {
        for (const backup of removed) {
          await fsp.writeFile(path.join(verdict.base, backup.file), backup.bytes)
            .catch(error => log(`cannot restore ${backup.file}: ${error?.message ?? error}`))
        }
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: worker.dir,
          status: 'skipped',
          files: removable,
          detail: `a run-owned file could not be removed (${removeError?.message ?? removeError}), so the `
            + 'branch was left unmerged and the files it would have replaced were restored',
        })
        continue
      }
      const merged = await run(verdict.base, [
        // The merge commit needs an identity; a host that never configured git
        // user.name must not turn a clean merge into a failure.
        '-c', 'user.name=dsh-superagent',
        '-c', 'user.email=superagent@localhost',
        'merge', '--no-ff', '--no-edit', '-m', `superagent: merge worker ${worker.index}`, worker.branch,
      ])
      if (merged.ok) {
        const declared = await declaredFilesIn(worker.dir, worker.artifacts)
        const released = await release({
          dir: worker.dir,
          branch: worker.branch,
          declared: declared.files,
        })
        outcomes.push({
          index: worker.index,
          branch: worker.branch,
          dir: released.released ? null : worker.dir,
          status: 'merged',
          files: [],
          detail: released.released ? null : `merged, but ${released.detail}`,
        })
        continue
      }
      const conflicted = await run(verdict.base, ['diff', '--name-only', '-z', '--diff-filter=U'])
      const files = splitZ(conflicted.stdout)
      const aborted = await run(verdict.base, ['merge', '--abort'])
      if (!aborted.ok) {
        log(`cannot abort the failed merge of ${worker.branch}: ${firstLine(aborted.stderr)}`)
      }
      // Abort restored tracked files but not the untracked ones this function
      // removed, so put their bytes back.
      for (const backup of backups) {
        await fsp.writeFile(path.join(verdict.base, backup.file), backup.bytes)
          .catch(error => log(`cannot restore ${backup.file}: ${error?.message ?? error}`))
      }
      outcomes.push({
        index: worker.index,
        branch: worker.branch,
        dir: worker.dir,
        status: files.length > 0 ? 'conflict' : 'failed',
        files,
        detail: files.length > 0
          ? `the change conflicts with work already in ${verdict.base}; the main checkout was restored and the branch kept`
          : firstLine(merged.stderr) || 'git merge failed',
      })
    }
    return outcomes
  }

  /**
   * Read the main checkout's uncommitted paths.
   *
   * The auto policy needs this before choosing shared-direct execution: an
   * unrelated dirty file is harmless, one in a worker's output path is not.
   *
   * @returns {Promise<{ ok: boolean, base: string | null, entries: Array<object>, reason: string | null }>}
   */
  async function status() {
    const verdict = await probe()
    if (!verdict.ok) return { ok: false, base: null, entries: [], reason: verdict.reason }
    // `-unormal` collapses a wholly untracked directory into one entry. `-uall`
    // listed every file under it: a checkout with 42k generated files overflowed
    // the output cap, this call returned ok:false, and the auto policy read that
    // as "nothing is dirty" and shared the directory between workers. Entries are
    // matched by path segment downstream, so a collapsed directory still matches
    // a declared deliverable inside it; and the policy now treats an unreadable
    // checkout as a reason to isolate rather than a clean one.
    const read = await readStatus(verdict.base, ['-unormal'], 'the main checkout')
    return { ok: read.ok, base: verdict.base, entries: read.entries, reason: read.reason }
  }

  return {
    probe,
    prepare,
    harvest,
    mergeAll,
    release,
    status,
    /** Declared artifacts on disk that no commit in the checkout holds. */
    uncommittedArtifacts,
    /** The resolved pool; available once `probe()` has found the repository. */
    get root() {
      return resolvedRoot
    },
    baseDir,
  }
}

/**
 * Render the workspace section of a run for `superagent_status` and the
 * notification. Kept here, next to the outcomes it describes, so the wording
 * cannot drift from what mergeAll actually recorded.
 *
 * @param {object | null} workspace - `run.workspace`.
 * @returns {string[]} zero or more lines.
 */
export function describeWorkspace(workspace) {
  if (!workspace || typeof workspace !== 'object') return []
  if (workspace.mode === 'unavailable') {
    return [
      `workspace: isolation was requested but is unavailable — ${workspace.reason}; `
      + `workers shared ${workspace.base ?? 'the main directory'}, so their edits can overwrite each other`,
    ]
  }
  if (workspace.mode === 'shared') {
    const how = workspace.serial ? 'one worker at a time' : 'disjoint files in parallel'
    const why = Array.isArray(workspace.reasons) && workspace.reasons.length > 0
      ? ` — ${workspace.reasons.join('; ')}`
      : ''
    return [`workspace: workers wrote directly in ${workspace.base ?? 'the session directory'} (${how})${why}`]
  }
  if (workspace.mode !== 'git-worktree') return []
  const merges = Array.isArray(workspace.merges) ? workspace.merges : []
  const lines = [
    `workspace: each worker ran in its own git worktree under ${workspace.root ?? workspace.base} `
    + `(main checkout ${workspace.base})`,
    // Said on every isolated run so the claim cannot grow by repetition: a
    // worktree is a worker boundary, not a sandbox for every child of the run.
    'workspace: 隔离范围仅限 worker：planner 继承会话 cwd；aggregator、verifier 在 run 专属 scratch 目录；'
    + 'reviewer 在 worker 的 checkout 内复核，只读依赖 reviewerPreset',
  ]
  if (workspace.deferred) {
    lines.push(`workspace: not merged — ${workspace.deferred}`)
  }
  if (workspace.baseNote) {
    lines.push(`workspace warning: ${workspace.baseNote}`)
  }
  for (const failure of Array.isArray(workspace.failures) ? workspace.failures : []) {
    lines.push(`workspace: [${failure.index}] could not get its own checkout — ${failure.reason}; it ran in the shared directory`)
  }
  for (const merge of merges) {
    if (merge.status === 'merged') {
      // A merged branch can still leave its checkout behind (ignored files no
      // commit holds), and that directory is only findable if it is named.
      lines.push(`workspace: [${merge.index}] merged back (${merge.branch})${merge.detail ? ` — ${merge.detail}` : ''}`)
    } else if (merge.status === 'no-changes') {
      lines.push(`workspace: [${merge.index}] changed no files${merge.detail ? ` — ${merge.detail}` : ''}`)
    } else if (merge.status === 'kept-artifacts') {
      // The branch may already be in HEAD (a hand merge, or an earlier run),
      // so "merge the branch" is not a real remedy here: the files exist only
      // inside the checkout and have to be copied out, or committed there
      // first. Both commands act on the paths this row names.
      const files = merge.files?.join(' ') || '<files>'
      const where = merge.dir ? ` ${merge.dir}` : '保留的 worktree'
      lines.push(
        `workspace: [${merge.index}] 保留了 worktree 中的文件但未合并 — ${files} `
        + `只存在于${where}，主 checkout 里没有这些文件`
        + `${merge.branch ? `；分支 ${merge.branch} 也保留着` : ''}`
        + `${merge.detail ? `（${merge.detail}）` : ''}。`
        + `手工收尾：先把这些文件从 worktree 复制到 ${workspace.base}（例如 cp -a ${merge.dir ?? '<worktree>'} 里的对应路径），`
        + '或在 worktree 里 git add -f 这些路径并提交，'
        + `${merge.branch ? `再在主 checkout 执行 git -C ${quote(workspace.base)} merge ${merge.branch}` : '然后删除该 worktree'}`,
      )
    } else if (merge.status === 'kept-leftovers') {
      // Nothing was promised here, so there is no copy instruction: the files
      // are build output or dependencies. Deleting them would lose work, so the
      // directory is kept and named, but the run is not downgraded over it.
      lines.push(
        `workspace: [${merge.index}] 没有需要合并的内容，但 worktree 被保留 — 里面还有不会被提交带走的文件 `
        + `(${merge.files?.join(', ') || 'ignored leftovers'})${merge.dir ? `，位于 ${merge.dir}` : ''}`
        + `${merge.detail ? `（${merge.detail}）` : ''}。这些不是声明的交付物，run 不因此降级；`
        + '需要清理时手工删除该 worktree 即可。',
      )
    } else if (merge.status === 'blocked-credentials') {
      // No merge recipe here: running the printed merge command would copy the
      // credential file into the main checkout, which is the thing this row
      // exists to stop.
      const files = merge.files?.join(' ') || '<credential files>'
      lines.push(
        `workspace: [${merge.index}] 拒绝合并 — 分支 ${merge.branch} 里有凭据文件 ${files}，`
        + '合并会把密钥带进主 checkout。请先在分支里移除或确认：'
        + `git -C ${quote(merge.dir ?? workspace.base)} rm --cached ${files} 并提交，`
        + `再 git -C ${quote(workspace.base)} merge --no-ff ${merge.branch}；`
        + `确认这些文件可以进仓库时，也可直接手工合并。分支与 worktree 都保留着`
        + `${merge.detail ? `（${merge.detail}）` : ''}。`,
      )
    } else if (merge.status === 'conflict') {
      lines.push(
        `workspace conflict: [${merge.index}] ${merge.files?.join(', ') || 'unmerged files'} — `
        + `branch ${merge.branch} kept at ${merge.dir}; the main checkout was restored, so nothing was lost. `
        + `Resolve with: git -C ${quote(workspace.base)} merge ${merge.branch}`,
      )
    } else {
      lines.push(
        `workspace: [${merge.index}] not merged (${merge.status}) — ${merge.detail ?? 'no detail'}`
        + `${merge.branch ? `; branch ${merge.branch} kept${merge.dir ? ` at ${merge.dir}` : ''}` : ''}`
        + `${merge.branch ? `. Finish with: git -C ${quote(workspace.base)} merge --no-ff ${merge.branch}` : ''}`,
      )
    }
  }
  return lines
}
