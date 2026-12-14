import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * Release-surface guards.
 *
 * Three files state the current version and one page states how to install the
 * package. They drifted: npm had 0.28.9, `plugin-index.json` still offered
 * 0.27.15, the changelog stopped at 0.28.1, and the site still told people to
 * install `@xiangyixie/dsh-superagent@0.9.3`. None of that breaks a test, so
 * this file turns it into one.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = file => readFile(path.join(root, file), 'utf8')

/** The published package name; the old `dsh-superagent` one is deprecated. */
const PACKAGE_NAME = '@xiangyixie/teamlead'

async function packageJson() {
  return JSON.parse(await read('package.json'))
}

test('plugin-index offers the version package.json ships', async () => {
  const pkg = await packageJson()
  const index = JSON.parse(await read('plugin-index.json'))
  const entry = (index.plugins ?? []).find(plugin => plugin.name === PACKAGE_NAME)
  assert.ok(entry, `plugin-index.json has no entry for ${PACKAGE_NAME}`)
  const newest = entry.versions?.[0]
  assert.ok(newest, 'the plugin entry lists no versions')
  assert.equal(newest.version, pkg.version,
    `plugin-index.json newest version is ${newest.version}, package.json is ${pkg.version}`)
  // A version entry without a source commit cannot be traced back to a tree.
  assert.match(newest.source?.commit ?? '', /^[0-9a-f]{40}$/u)
  assert.equal(typeof newest.publishTimestamp, 'number')
})

test('the changelog has a section for the shipped version', async () => {
  const pkg = await packageJson()
  const changelog = await read('CHANGELOG.md')
  assert.match(changelog, new RegExp(`^## ${pkg.version} `, 'mu'),
    `CHANGELOG.md has no "## ${pkg.version}" section`)
  // Unreleased work is allowed at the top, but it must say so instead of
  // borrowing the released version number.
  const headings = [...changelog.matchAll(/^## (.+)$/gmu)].map(match => match[1])
  assert.ok(headings.length > 0)
  assert.ok(!/^v?\d+\.\d+\.\d+/.test(headings[0]) || headings[0].startsWith(pkg.version),
    `the newest changelog section (${headings[0]}) is neither unreleased nor the shipped version`)
})

test('the site installs the current package, not the retired one', async () => {
  const index = await read('docs/site/index.html')
  const quickstart = await read('docs/site/quickstart.md')

  for (const [name, text] of [['docs/site/index.html', index], ['docs/site/quickstart.md', quickstart]]) {
    assert.ok(text.includes(PACKAGE_NAME), `${name} never names ${PACKAGE_NAME}`)
    assert.ok(!text.includes('@xiangyixie/dsh-superagent@0.9.3'),
      `${name} still tells readers to install the retired 0.9.3 package`)
  }

  // A hand-written version in an install line is the thing that goes stale, so
  // the site must either pin the shipped version or leave the tag out.
  const pkg = await packageJson()
  const pinned = [...index.matchAll(new RegExp(`${PACKAGE_NAME}@([0-9][^\\s<"'\`]*)`, 'gu'))]
    .map(match => match[1])
  for (const version of pinned) {
    assert.equal(version, pkg.version,
      `docs/site/index.html pins ${version} but package.json is ${pkg.version}`)
  }
})

test('the English README documents the capabilities the CLI now has', async () => {
  // These were reachable only from the engine and the Chinese manual; someone
  // reading the English README had no way to know they exist.
  const surfaces = [
    'teamlead roles',
    'teamlead flow',
    '--reviewer',
    'teamlead answer',
    'teamlead sessions',
    '--html',
    '--im',
  ]
  const index = await read('docs/site/index.html')
  for (const file of ['README.en.md', 'README.md']) {
    const text = await read(file)
    for (const surface of surfaces) {
      assert.ok(text.includes(surface), `${file} never mentions ${surface}`)
    }
  }
  for (const surface of ['teamlead roles', 'teamlead flow', 'teamlead sessions']) {
    assert.ok(index.includes(surface), `docs/site/index.html never mentions ${surface}`)
  }
})
