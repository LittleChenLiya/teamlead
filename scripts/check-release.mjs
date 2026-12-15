#!/usr/bin/env node
/**
 * Version gate for the release path.
 *
 * One version lives in three hand-edited files: `package.json` (what npm
 * publishes), `server.json` (what the MCP registry reads) and
 * `plugins/<name>/.claude-plugin/plugin.json` (what Claude Code installs).
 * Nothing compared them before a tag existed, so a plugin manifest that stayed
 * on the previous version turned a tag into four red CI jobs that could no
 * longer be moved.
 *
 * Rules: a version field that disagrees with `package.json` fails the run and
 * names the field; a `GITHUB_REF_NAME` beginning with `v` must be `v` plus the
 * package version; `CHANGELOG.md` and `plugin-index.json` lagging behind only
 * warns, because both are written by hand after the publish.
 */
import { realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function readJson(file) {
  const text = await readFile(file, 'utf8')
  return JSON.parse(text)
}

async function exists(file) {
  try {
    await readFile(file)
    return true
  } catch {
    return false
  }
}

/** Every `plugins/<name>/.claude-plugin/plugin.json`, in a stable order. */
async function pluginManifests(root) {
  const pluginsDir = path.join(root, 'plugins')
  let entries
  try {
    entries = await readdir(pluginsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const manifests = []
  for (const entry of entries.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = `plugins/${entry.name}/.claude-plugin/plugin.json`
    const file = path.join(pluginsDir, entry.name, '.claude-plugin', 'plugin.json')
    if (await exists(file)) manifests.push({ field: `${relative}#version`, value: (await readJson(file)).version })
  }
  return manifests
}

/** First `## <version>` heading in the changelog, or null. */
async function changelogVersion(root) {
  let text
  try {
    text = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')
  } catch {
    return null
  }
  const match = /^##\s+(\S+)/mu.exec(text)
  return match ? match[1] : null
}

/** Newest entry in the plugin index, or null. */
async function pluginIndexVersion(root) {
  let index
  try {
    index = await readJson(path.join(root, 'plugin-index.json'))
  } catch {
    return null
  }
  return index.plugins?.[0]?.versions?.[0]?.version ?? null
}

/**
 * Compare the three version sources plus the tag name, without touching disk.
 *
 * `root` and `refName` are injectable so tests can point at a temporary
 * checkout instead of the real one.
 */
export async function checkRelease({ root = defaultRoot, refName = process.env.GITHUB_REF_NAME } = {}) {
  const pkg = await readJson(path.join(root, 'package.json'))
  const expected = pkg.version
  if (typeof expected !== 'string' || expected.length === 0) {
    throw new Error(`package.json has no version at ${path.join(root, 'package.json')}`)
  }

  const server = await readJson(path.join(root, 'server.json'))
  const claims = [{ field: 'server.json#version', value: server.version }]
  for (const [index, entry] of (server.packages ?? []).entries()) {
    claims.push({ field: `server.json#packages[${index}].version`, value: entry?.version })
  }
  const pluginClaims = await pluginManifests(root)
  claims.push(...pluginClaims)

  const mismatches = []
  const checked = []
  for (const claim of claims) {
    if (claim.value === expected) checked.push(claim)
    else {
      mismatches.push({
        field: claim.field,
        expected,
        actual: claim.value ?? '(missing)',
      })
    }
  }

  // A `v*` tag is the publish trigger; it has to name the version being shipped.
  const tag = typeof refName === 'string' ? refName.trim() : ''
  const tagChecked = tag.startsWith('v')
  const tagMatches = tagChecked && tag === `v${expected}`
  if (tagChecked && !tagMatches) {
    mismatches.push({ field: 'GITHUB_REF_NAME', expected: `v${expected}`, actual: tag })
  }

  const warnings = []
  if (pluginClaims.length === 0) warnings.push('plugins/ has no .claude-plugin/plugin.json, nothing compared there')
  const changelog = await changelogVersion(root)
  if (changelog === null) warnings.push('CHANGELOG.md has no "## <version>" heading')
  else if (changelog !== expected) warnings.push(`CHANGELOG.md newest heading is ${changelog}, package.json is ${expected}`)
  const indexed = await pluginIndexVersion(root)
  if (indexed === null) warnings.push('plugin-index.json has no version entry')
  else if (indexed !== expected) warnings.push(`plugin-index.json newest entry is ${indexed}, package.json is ${expected}`)

  return {
    ok: mismatches.length === 0,
    version: expected,
    checked,
    mismatches,
    warnings,
    tagChecked,
    tagMatches,
    refName: tag || null,
  }
}

function report(result) {
  console.log(`check-release: package.json version ${result.version}, ${result.checked.length} other version field(s) agree`)
  for (const item of result.checked) console.log(`  ok   ${item.field} ${item.value}`)
  if (result.tagMatches) console.log(`  ok   GITHUB_REF_NAME ${result.refName} matches v${result.version}`)
  else if (result.tagChecked) console.log(`  bad  GITHUB_REF_NAME ${result.refName} is not v${result.version}`)
  else if (result.refName) console.log(`  skip tag check: GITHUB_REF_NAME=${result.refName} does not start with v`)
  else console.log('  skip tag check: GITHUB_REF_NAME is not set')
  for (const warning of result.warnings) console.log(`  warn ${warning}`)
  if (result.ok) return
  console.error(`check-release: ${result.mismatches.length} version mismatch(es)`)
  for (const item of result.mismatches) {
    console.error(`  - ${item.field}: expected ${item.expected}, got ${item.actual}`)
  }
  console.error('check-release: bump every file together before tagging')
}

/**
 * Whether this file is the process entry point.
 *
 * Follow the real path: a symlinked copy (an `npx` cache, a `.bin` link) used
 * to look like an import, so the gate printed nothing and exited 0 — the
 * worst possible answer from a release check.
 */
function isEntryPoint() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  }
}

const invokedDirectly = isEntryPoint()

if (invokedDirectly) {
  let result
  try {
    result = await checkRelease()
  } catch (error) {
    console.error(`check-release: ${error?.message ?? error}`)
    process.exit(1)
  }
  report(result)
  if (!result.ok) process.exit(1)
}
