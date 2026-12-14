import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * `engines.dsh` guards.
 *
 * dsh enforces the range at install and at profile startup with
 * `semver.satisfies(version, range, { includePrerelease: true })`
 * (`@deepseek-ai/dsh-app-boot`). Issue #17 was a range that stopped at
 * `<0.3.0-0`, so dsh 0.3.0-rc.2 refused to install the plugin at all.
 */

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'))
const range = pkg.engines.dsh

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value)
  assert.ok(match, `${value} is not a plain semantic version`)
  return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] }
}

function comparePre(left, right) {
  if (!/^\d+$/.test(left) || !/^\d+$/.test(right)) {
    if (/^\d+$/.test(left) !== /^\d+$/.test(right)) return /^\d+$/.test(left) ? -1 : 1
    return left < right ? -1 : left > right ? 1 : 0
  }
  return Number(left) - Number(right)
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    const delta = left.core[index] - right.core[index]
    if (delta !== 0) return delta
  }
  // A release outranks its own prereleases.
  if (left.pre.length === 0 || right.pre.length === 0) return right.pre.length - left.pre.length
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    if (left.pre[index] === undefined) return -1
    if (right.pre[index] === undefined) return 1
    const delta = comparePre(left.pre[index], right.pre[index])
    if (delta !== 0) return delta
  }
  return 0
}

/** Space-separated `>=` / `<` comparators, with prereleases participating like the host. */
function satisfies(version, declared) {
  const parsed = parseVersion(version)
  return declared.trim().split(/\s+/).every(comparator => {
    const match = /^(>=|<=|>|<)(.+)$/.exec(comparator)
    assert.ok(match, `unsupported comparator ${comparator}`)
    const delta = compareVersions(parsed, parseVersion(match[2]))
    if (match[1] === '>=') return delta >= 0
    if (match[1] === '<=') return delta <= 0
    return match[1] === '>' ? delta > 0 : delta < 0
  })
}

test('the declared host range admits every dsh release the plugin supports', () => {
  for (const version of [
    '0.2.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.4',
    '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0', '0.3.7',
  ]) {
    assert.equal(satisfies(version, range), true, `dsh ${version} must satisfy engines.dsh ${range}`)
  }
})

test('the declared host range still rejects unsupported hosts', () => {
  for (const version of ['0.2.1-rc.5', '0.2.2-alpha.3', '0.4.0-rc.1', '0.4.0', '1.0.0']) {
    assert.equal(satisfies(version, range), false, `dsh ${version} must not satisfy engines.dsh ${range}`)
  }
})

test('the compatibility docs quote the same range as package.json', async () => {
  const normalize = text => text.replace(/([<>]=?)\s+/g, '$1')
  for (const file of ['docs/host-compat.md', 'docs/site/quickstart.md']) {
    const text = await readFile(path.join(packageRoot, file), 'utf8')
    assert.ok(normalize(text).includes(normalize(range)), `${file} must quote engines.dsh ${range}`)
  }
})
