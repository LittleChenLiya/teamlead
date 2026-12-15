import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { checkRelease } from '../scripts/check-release.mjs'

/**
 * Release-gate coverage.
 *
 * The gate exists because a plugin manifest that stayed one version behind
 * `package.json` was only noticed after the tag was pushed. These cases build a
 * throwaway checkout per test: no real git tag, no edits to the real files.
 */

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const run = promisify(execFile)

async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

/** A minimal checkout: the three version files, plus the two advisory files. */
async function checkout({ version = '1.2.3', server, packages, plugin, changelog, index } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'teamlead-release-'))
  const manifestDir = path.join(root, 'plugins', 'teamlead', '.claude-plugin')
  await mkdir(manifestDir, { recursive: true })
  await writeJson(path.join(root, 'package.json'), { name: '@xiangyixie/teamlead', version })
  await writeJson(path.join(root, 'server.json'), {
    name: 'io.github.LittleChenLiya/teamlead',
    version: server ?? version,
    packages: [{ registryType: 'npm', version: packages ?? server ?? version }],
  })
  await writeJson(path.join(manifestDir, 'plugin.json'), { name: 'teamlead', version: plugin ?? version })
  await writeFile(path.join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## ${changelog ?? version} — 2026-12-15\n\n- fixture\n`)
  await writeJson(path.join(root, 'plugin-index.json'), {
    plugins: [{ name: '@xiangyixie/teamlead', versions: [{ version: index ?? version }, { version: '0.0.1' }] }],
  })
  return root
}

test('three agreeing files and a matching v tag pass', async () => {
  const root = await checkout({ version: '1.2.3' })
  const result = await checkRelease({ root, refName: 'v1.2.3' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.mismatches, [])
  assert.deepEqual(result.checked.map(item => item.field), [
    'server.json#version',
    'server.json#packages[0].version',
    'plugins/teamlead/.claude-plugin/plugin.json#version',
  ])
  assert.equal(result.tagChecked, true)
  assert.equal(result.tagMatches, true)
})

test('one file behind package.json fails and names the field', async () => {
  const pluginDrift = await checkout({ version: '1.2.3', plugin: '1.2.2' })
  const first = await checkRelease({ root: pluginDrift, refName: '' })
  assert.equal(first.ok, false)
  assert.deepEqual(first.mismatches, [{
    field: 'plugins/teamlead/.claude-plugin/plugin.json#version',
    expected: '1.2.3',
    actual: '1.2.2',
  }])

  // server.json carries the version twice; both copies are checked.
  const serverDrift = await checkout({ version: '1.2.3', server: '1.2.2', packages: '1.2.3' })
  const second = await checkRelease({ root: serverDrift, refName: '' })
  assert.equal(second.ok, false)
  assert.deepEqual(second.mismatches, [{ field: 'server.json#version', expected: '1.2.3', actual: '1.2.2' }])
})

test('a v tag that does not name the package version fails', async () => {
  const root = await checkout({ version: '1.2.3' })
  const result = await checkRelease({ root, refName: 'v1.2.4' })
  assert.equal(result.ok, false)
  assert.deepEqual(result.mismatches, [{ field: 'GITHUB_REF_NAME', expected: 'v1.2.3', actual: 'v1.2.4' }])
})

test('no tag skips the tag check instead of failing', async () => {
  const root = await checkout({ version: '1.2.3' })
  // `undefined` means "read GITHUB_REF_NAME", so this test never passes it:
  // on a pull_request run GitHub sets it to `<number>/merge`, not to a tag.
  const branch = await checkRelease({ root, refName: 'main' })
  assert.equal(branch.ok, true)
  assert.equal(branch.tagChecked, false)

  const absent = await checkRelease({ root, refName: null })
  assert.equal(absent.ok, true)
  assert.equal(absent.tagChecked, false)
  assert.equal(absent.refName, null)

  const empty = await checkRelease({ root, refName: '' })
  assert.equal(empty.ok, true)
  assert.equal(empty.tagChecked, false)
})

test('a lagging changelog or plugin index only warns', async () => {
  const root = await checkout({ version: '1.2.3', changelog: '1.2.2', index: '1.0.0' })
  const result = await checkRelease({ root, refName: 'v1.2.3' })
  assert.equal(result.ok, true)
  assert.equal(result.warnings.length, 2)
  assert.match(result.warnings[0], /CHANGELOG\.md newest heading is 1\.2\.2/u)
  assert.match(result.warnings[1], /plugin-index\.json newest entry is 1\.0\.0/u)
})

test('the CLI still runs the gate when reached through a symlink', {
  // npm uses .cmd shims on Windows, so only the POSIX link can regress.
  skip: process.platform === 'win32' ? 'no symlinked bins on Windows' : false,
}, async () => {
  // A `.bin`-style link made the entry check look like an import, so the gate
  // printed nothing and exited 0 — a release check that silently passes.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'teamlead-release-link-'))
  const link = path.join(dir, 'check-release.mjs')
  await symlink(path.join(packageRoot, 'scripts', 'check-release.mjs'), link)
  const { stdout } = await run(process.execPath, [link], {
    cwd: packageRoot,
    env: { ...process.env, GITHUB_REF_NAME: '' },
  })
  assert.match(stdout, /check-release: package\.json version \d+\.\d+\.\d+/u)
})

test('the CLI passes on this checkout and exits 1 on a wrong v tag', async () => {
  const env = { ...process.env, GITHUB_REF_NAME: '' }
  const { stdout } = await run(process.execPath, ['scripts/check-release.mjs'], { cwd: packageRoot, env })
  assert.match(stdout, /check-release: package\.json version \d+\.\d+\.\d+/u)
  assert.match(stdout, /skip tag check/u)

  await assert.rejects(
    run(process.execPath, ['scripts/check-release.mjs'], { cwd: packageRoot, env: { ...env, GITHUB_REF_NAME: 'v0.0.1' } }),
    error => {
      assert.equal(error.code, 1)
      assert.match(error.stderr, /GITHUB_REF_NAME: expected v\d+\.\d+\.\d+, got v0\.0\.1/u)
      return true
    },
  )
})
