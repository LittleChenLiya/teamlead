import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * Release-layout guards.
 *
 * `package.json` carries two hand-maintained lists: the `files` whitelist that
 * decides what npm ships, and the `test` script that decides what CI runs.
 * Both fail silently when they drift — a module missing from `files` ships a
 * tarball that cannot import itself, a test missing from the script is never
 * executed. These tests turn both mistakes into a red build.
 */

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'))
const toPosix = value => value.split(path.sep).join('/')

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await walk(full))
    else files.push(full)
  }
  return files
}

test('every lib module is listed in the files whitelist', async () => {
  const listed = new Set(pkg.files)
  const modules = (await walk(path.join(packageRoot, 'lib')))
    .map(file => toPosix(path.relative(packageRoot, file)))
  const missing = modules.filter(file => !listed.has(file))
  assert.deepEqual(missing, [],
    `these lib files are absent from package.json "files" and would be dropped from the tarball: ${missing.join(', ')}`)
})

test('the files whitelist has no entry that the package cannot find', () => {
  const vanished = pkg.files.filter(entry => !entry.includes('*') && !existsSync(path.join(packageRoot, entry)))
  assert.deepEqual(vanished, [],
    `these "files" entries do not exist on disk: ${vanished.join(', ')}`)
})

test('the bin map points at shipped files that exist', () => {
  const entries = Object.values(pkg.bin ?? {})
  assert.ok(entries.length > 0, 'the package must expose at least one bin')
  for (const entry of entries) {
    assert.ok(existsSync(path.join(packageRoot, entry)), `bin entry ${entry} is missing on disk`)
    assert.ok(pkg.files.includes(entry), `bin entry ${entry} must be listed in "files"`)
  }
})

test('the install commands in the docs name the version this package publishes', async () => {
  // 1.0.1 shipped while README and DETAIL still told readers to install 1.0.0.
  // A pinned install command is the one doc line that must move with the
  // version, so it is checked instead of remembered. Prose that mentions an
  // older version in passing (the migration note) is not an install command.
  const patterns = [
    /dsh plugin[^\n]*add @xiangyixie\/teamlead@(\d+\.\d+\.\d+)/gu,
    /\*\*(?:Package name|包名)\*\*[:：]\s*`@xiangyixie\/teamlead@(\d+\.\d+\.\d+)`/gu,
  ]
  const files = ['README.md', 'README.en.md', 'README.zh.md', 'docs/DETAIL.md', 'docs/DETAIL.zh.md']
  for (const file of files) {
    const text = await readFile(path.join(packageRoot, file), 'utf8')
    const named = patterns.flatMap(pattern => [...text.matchAll(pattern)].map(match => match[1]))
    assert.ok(named.length > 0, `${file} must show the versioned install command`)
    for (const version of named) {
      assert.equal(version, pkg.version,
        `${file} tells the reader to install ${version}, but this package is ${pkg.version}`)
    }
  }
})

test('npm run check runs the first-run evaluation', () => {
  // The eval script claims a regression fails CI. That was false while `check`
  // skipped it: the only caller was a test wrapper and CI never named the gate.
  const check = pkg.scripts?.check ?? ''
  assert.match(check, /eval:first-run/u,
    `npm run check must run the deterministic eval gate, otherwise a broken first run stays green: ${check}`)
})

test('CI runs the documented gate, not a narrower command', async () => {
  const workflow = await readFile(path.join(packageRoot, '.github', 'workflows', 'test.yml'), 'utf8')
  const invoked = workflow.split(/\r?\n/u)
    .map(line => line.match(/^\s*run:\s*(.+)$/u)?.[1]?.trim() ?? '')
    .filter(Boolean)
  assert.ok(invoked.includes('npm run check'),
    `CI must run the command CONTRIBUTING tells contributors to run; it currently runs: ${invoked.join(' | ')}`)
})

test('both READMEs document how to run the eval and the benchmark', async () => {
  for (const file of ['README.md', 'README.en.md', 'README.zh.md']) {
    const text = await readFile(path.join(packageRoot, file), 'utf8')
    for (const command of ['npm run eval:first-run', 'npm run benchmark:parity']) {
      assert.ok(text.includes(command), `${file} must document \`${command}\``)
    }
  }
})

test('npm test executes every test file in test/', async () => {
  const script = pkg.scripts?.test ?? ''
  assert.ok(script.includes('--test'), 'the test script must run the node test runner')
  const files = (await readdir(path.join(packageRoot, 'test'))).filter(name => name.endsWith('.test.mjs'))
  assert.ok(files.length > 0, 'test/ must contain test files')
  if (script.includes('*')) {
    assert.match(script, /(?:^|\s)['"]?test\/\*\.test\.mjs/u,
      'the test script must glob test/*.test.mjs so newly added tests run without editing the script')
    return
  }
  const missing = files.filter(name => !script.includes(`test/${name}`))
  assert.deepEqual(missing, [],
    `these test files exist but the explicit npm test list never runs them: ${missing.join(', ')}`)
})
