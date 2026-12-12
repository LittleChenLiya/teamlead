import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  SETUP_BEGIN,
  SETUP_END,
  applySetup,
  parseSetupArgs,
  planSetup,
  resolveHostPath,
  resolveSetupPaths,
  runSetup,
  updateCodexToml,
  updateInstructions,
} from '../lib/setup.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tempBase = process.env.TEAMLEAD_EVAL_TMP ?? process.env.TEMP ?? path.join(root, 'qa', 'tmp')

async function fixture(t) {
  await fsp.mkdir(tempBase, { recursive: true })
  const dir = await fsp.mkdtemp(path.join(tempBase, 'teamlead-setup-'))
  t.after(async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { await fsp.rm(dir, { recursive: true, force: true }); return } catch { await new Promise(r => setTimeout(r, 100)) }
    }
  })
  const home = path.join(dir, 'home with spaces')
  const codexHome = path.join(home, '.codex')
  const claudeDir = path.join(home, '.claude')
  const claudeJson = path.join(home, '.claude.json')
  await fsp.mkdir(codexHome, { recursive: true })
  await fsp.mkdir(claudeDir, { recursive: true })
  return { dir, home, codexHome, claudeDir, claudeJson, config: path.join(codexHome, 'config.toml') }
}

function options(paths, extra = {}) {
  return {
    host: 'all',
    backend: null,
    agentsMd: true,
    dryRun: false,
    force: false,
    ...paths,
    ...extra,
  }
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

test('parseSetupArgs validates host, backend and boolean flags', () => {
  assert.deepEqual(parseSetupArgs(['--host', 'codex', '--dry-run']), {
    host: 'codex', backend: null, cwd: null, stateDir: null,
    dryRun: true, agentsMd: true, force: false, help: false,
  })
  assert.equal(parseSetupArgs(['--no-agents-md']).agentsMd, false)
  assert.throws(() => parseSetupArgs(['--host', 'vim']), /只能是/u)
  assert.throws(() => parseSetupArgs(['--backend', 'nope']), /未知 backend/u)
  assert.throws(() => parseSetupArgs(['--cwd']), /需要一个值/u)
})

test('Codex setup preserves other tables, is idempotent and backs up the original', async t => {
  const f = await fixture(t)
  const original = `model = "gpt-test"\n\n[mcp_servers.other]\ncommand = "other"\n\n[mcp_servers.teamlead.env]\nOLD = "1"\n\n[profiles.test]\nmodel = "x"\n`
  await fsp.writeFile(f.config, original, 'utf8')
  await fsp.writeFile(path.join(f.codexHome, 'AGENTS.md'), '# My rules\n\n- keep this\n', 'utf8')
  const opts = options(f, { host: 'codex', backend: 'codex' })

  const first = await applySetup(opts, {})
  const configText = await fsp.readFile(f.config, 'utf8')
  assert.match(configText, /^model = "gpt-test"$/mu)
  assert.match(configText, /\[mcp_servers\.other\]/u)
  assert.match(configText, /command = "other"/u)
  assert.match(configText, /\[profiles\.test\]/u)
  assert.equal((configText.match(/\[mcp_servers\.teamlead\]/gu) ?? []).length, 1)
  assert.doesNotMatch(configText, /mcp_servers\.teamlead\.env/u, 'old owned child table should be replaced')
  assert.match(configText, /teamlead-mcp\.js/u)
  assert.match(configText, /--backend", "codex/u)
  assert.ok(first.changes.find(item => item.kind === 'mcp').backup)
  const backup = first.changes.find(item => item.kind === 'mcp').backup
  assert.equal(await fsp.readFile(backup, 'utf8'), original)

  const instructionsPath = path.join(f.codexHome, 'AGENTS.md')
  const instructions = await fsp.readFile(instructionsPath, 'utf8')
  assert.match(instructions, /# My rules/u)
  assert.match(instructions, /- keep this/u)
  assert.equal((instructions.match(/<!-- teamlead:begin -->/gu) ?? []).length, 1)

  const second = await applySetup(opts, {})
  assert.equal(second.changes.every(item => item.action === 'unchanged'), true)
  assert.equal(await fsp.readFile(f.config, 'utf8'), configText)
  assert.equal(await fsp.readFile(instructionsPath, 'utf8'), instructions)
})

test('dry-run creates nothing and leaves existing bytes untouched', async t => {
  const f = await fixture(t)
  const original = '[mcp_servers.other]\ncommand = "x"\n'
  await fsp.writeFile(f.config, original)
  const before = digest(await fsp.readFile(f.config, 'utf8'))
  const result = await applySetup(options(f, { host: 'codex', dryRun: true }), {})
  assert.equal(result.changes.length, 2)
  assert.equal(result.changes.every(item => ['create', 'update'].includes(item.action) && item.backup === null), true)
  assert.equal(digest(await fsp.readFile(f.config, 'utf8')), before)
  await assert.rejects(fsp.access(path.join(f.codexHome, 'AGENTS.md')), /ENOENT/u)
  const entries = await fsp.readdir(f.codexHome)
  assert.deepEqual(entries, ['config.toml'])
})

test('Claude setup keeps every other JSON field and rejects invalid JSON safely', async t => {
  const f = await fixture(t)
  const original = {
    theme: 'dark',
    projects: { '/tmp/x': { history: ['keep'] } },
    mcpServers: { other: { command: 'other', args: ['--x'] } },
  }
  const originalText = JSON.stringify(original, null, 2)
  await fsp.writeFile(f.claudeJson, originalText)
  const opts = options(f, { host: 'claude', backend: 'claude' })
  await applySetup(opts, {})
  const written = JSON.parse(await fsp.readFile(f.claudeJson, 'utf8'))
  assert.equal(written.theme, 'dark')
  assert.deepEqual(written.projects, original.projects)
  assert.deepEqual(written.mcpServers.other, original.mcpServers.other)
  assert.equal(written.mcpServers.teamlead.command, process.execPath)
  assert.ok(written.mcpServers.teamlead.args[0].endsWith('teamlead-mcp.js'))
  assert.deepEqual(written.mcpServers.teamlead.args.slice(1), ['--backend', 'claude'])

  const once = await fsp.readFile(f.claudeJson, 'utf8')
  const second = await applySetup(opts, {})
  assert.ok(second.changes.every(item => item.action === 'unchanged'))
  assert.equal(await fsp.readFile(f.claudeJson, 'utf8'), once)

  await fsp.writeFile(f.claudeJson, '{ broken json')
  const brokenBefore = await fsp.readFile(f.claudeJson, 'utf8')
  await assert.rejects(planSetup(options(f, { host: 'claude' }), {}), /不是有效 JSON/u)
  assert.equal(await fsp.readFile(f.claudeJson, 'utf8'), brokenBefore)
  const forced = await applySetup(options(f, { host: 'claude', force: true }), {})
  assert.ok(forced.warnings.some(item => item.includes('无法解析')))
  const rebuilt = JSON.parse(await fsp.readFile(f.claudeJson, 'utf8'))
  assert.ok(rebuilt.mcpServers.teamlead)
  assert.equal(await fsp.readFile(forced.changes.find(c => c.kind === 'mcp').backup, 'utf8'), brokenBefore)
})

test('--no-agents-md only changes MCP, and paths with spaces are valid TOML/JSON', async t => {
  const f = await fixture(t)
  const result = await applySetup(options(f, {
    host: 'all', backend: 'codex', agentsMd: false, cwd: f.home, stateDir: path.join(f.dir, 'state space'),
  }), {})
  assert.equal(result.changes.length, 2)
  assert.equal(result.changes.every(item => item.kind === 'mcp'), true)
  const toml = await fsp.readFile(f.config, 'utf8')
  assert.match(toml, new RegExp(JSON.stringify(path.join(f.dir, 'state space')).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  const mcpLine = toml.split(/\r?\n/u).find(line => line.startsWith('args = '))
  assert.ok(mcpLine, 'missing args line')
  assert.doesNotThrow(() => JSON.parse(mcpLine.slice('args = '.length)), 'args must be a JSON/TOML array of strings')
  assert.equal(JSON.parse(mcpLine.slice('args = '.length)).at(-1), path.join(f.dir, 'state space'))
  const claude = JSON.parse(await fsp.readFile(f.claudeJson, 'utf8'))
  assert.ok(claude.mcpServers.teamlead.args.includes(path.resolve(f.home)))
  await assert.rejects(fsp.access(path.join(f.codexHome, 'AGENTS.md')), /ENOENT/u)
  await assert.rejects(fsp.access(path.join(f.claudeDir, 'CLAUDE.md')), /ENOENT/u)
})

test('--no-agents-md preserves existing instruction files byte for byte', async t => {
  const f = await fixture(t)
  const codexRules = '# Existing Codex rules\r\n\r\n- keep me\r\n'
  const claudeRules = '# Existing Claude rules\n\n- keep me too\n'
  await fsp.writeFile(path.join(f.codexHome, 'AGENTS.md'), codexRules)
  await fsp.writeFile(path.join(f.claudeDir, 'CLAUDE.md'), claudeRules)
  const result = await applySetup(options(f, { host: 'all', agentsMd: false }), {})
  assert.equal(result.changes.length, 2)
  assert.equal(result.changes.some(change => change.kind === 'instructions'), false)
  assert.equal(await fsp.readFile(path.join(f.codexHome, 'AGENTS.md'), 'utf8'), codexRules)
  assert.equal(await fsp.readFile(path.join(f.claudeDir, 'CLAUDE.md'), 'utf8'), claudeRules)
})

test('instruction update migrates the old English section without duplicating markers', () => {
  const old = 'Before\n\n## teamlead Scheduling\n\nold teamlead_run rules\n\n## Disk Space\n\nkeep disk\n'
  const migrated = updateInstructions(old)
  assert.match(migrated, /Before/u)
  assert.match(migrated, /## Disk Space/u)
  assert.match(migrated, /keep disk/u)
  assert.doesNotMatch(migrated, /old rules/u)
  assert.equal((migrated.match(new RegExp(SETUP_BEGIN, 'gu')) ?? []).length, 1)
  assert.equal((migrated.match(new RegExp(SETUP_END, 'gu')) ?? []).length, 1)
  const updated = updateInstructions(migrated)
  assert.equal(updated, migrated)
})

test('CLI setup --help and invalid flags return the expected exit codes', async () => {
  const out = []
  const err = []
  const stdout = { write: text => out.push(text) }
  const stderr = { write: text => err.push(text) }
  assert.equal(await runSetup(['--help'], { stdout, stderr }), 0)
  assert.match(out.join(''), /--host/u)
  assert.equal(await runSetup(['--host', 'bad'], { stdout, stderr }), 2)
  assert.match(err.join(''), /只能是 codex/u)
})

test('quoted table keys, array-table boundaries and inline teamlead entries are safe', () => {
  const block = '[mcp_servers.teamlead]\ncommand = "new"'
  const quoted = '[mcp_servers."teamlead"]\ncommand = "old"\n\n[mcp_servers.teamlead.env]\nX = "1"\n\n[[hooks]]\nevent = "x"\n'
  const updated = updateCodexToml(quoted, block)
  assert.equal((updated.match(/\[mcp_servers\.teamlead\]/gu) ?? []).length, 1)
  assert.doesNotMatch(updated, /command = "old"/u)
  assert.doesNotMatch(updated, /teamlead\.env/u)
  assert.match(updated, /\[\[hooks\]\]/u)
  assert.match(updated, /event = "x"/u)
  assert.match(updated, /command = "new"/u)
  assert.equal(updateCodexToml(updated, block), `${updated}`)

  const inline = '[mcp_servers]\nother = { command = "x" }\n"teamlead" = { command = "old" }\n\n[profiles.x]\nmodel = "m"\n'
  const inlined = updateCodexToml(inline, block)
  assert.doesNotMatch(inlined, /command = "old"/u)
  assert.match(inlined, /other = \{ command = "x" \}/u)
  assert.match(inlined, /\[profiles\.x\]/u)
  assert.equal((inlined.match(/\[mcp_servers\.teamlead\]/gu) ?? []).length, 1)

  const childFirst = updateCodexToml('[mcp_servers.teamlead.env]\nX = "1"\n\n[mcp_servers.teamlead]\ncommand = "old"\n\n[other]\nx = 1\n', block)
  assert.doesNotMatch(childFirst, /X = "1"|command = "old"/u)
  assert.match(childFirst, /\[other\]/u)
  assert.equal((childFirst.match(/\[mcp_servers\.teamlead\]/gu) ?? []).length, 1)
})

test('literal dotted table names and unrelated teamlead.* servers are not owned', () => {
  const raw = '["mcp_servers.teamlead"]\ncommand = "literal-top-level"\n\n[mcp_servers."teamlead.env"]\nX = "keep"\n\n[mcp_servers]\nteamleadish.command = "keep-too"\n'
  const updated = updateCodexToml(raw, '[mcp_servers.teamlead]\ncommand = "new"')
  assert.match(updated, /\["mcp_servers\.teamlead"\]/u)
  assert.match(updated, /command = "literal-top-level"/u)
  assert.match(updated, /\[mcp_servers\."teamlead\.env"\]/u)
  assert.match(updated, /X = "keep"/u)
  assert.match(updated, /teamleadish\.command = "keep-too"/u)
  assert.match(updated, /^\[mcp_servers\.teamlead\]$/mu)
})

test('dotted assignments inside [mcp_servers] are removed and first append is stable', () => {
  const raw = '[mcp_servers]\nother = { command = "x" }\nteamlead.command = "old"\n"teamlead".args = ["--old"]\n\n[profiles.x]\nmodel = "m"\n'
  const block = '[mcp_servers.teamlead]\ncommand = "new"'
  const updated = updateCodexToml(raw, block)
  assert.doesNotMatch(updated, /teamlead\.command|"teamlead"\.args|--old/u)
  assert.match(updated, /other = \{ command = "x" \}/u)
  assert.match(updated, /\[profiles\.x\]/u)
  assert.equal((updated.match(/^\[mcp_servers\.teamlead\]$/gmu) ?? []).length, 1)
  assert.equal(updateCodexToml(updated, block), updated)

  const appended = updateCodexToml('model = "gpt"\n', block)
  assert.equal(updateCodexToml(appended, block), appended)
  assert.doesNotMatch(appended, /model = "gpt"\n\n\n\[mcp_servers/u)
})

test('multiline dotted teamlead assignments are refused instead of partially deleted', () => {
  const raw = '[mcp_servers]\nteamlead.args = [\n  "--old",\n]\n'
  assert.throws(() => updateCodexToml(raw, '[mcp_servers.teamlead]\ncommand = "new"'), /跨行/u)
})

test('root-level mcp_servers dotted assignments and empty inline tables are handled', () => {
  const block = '[mcp_servers.teamlead]\ncommand = "new"'
  for (const raw of [
    'mcp_servers.teamlead.command = "old"\nmcp_servers.teamlead.args = ["--old"]\nmodel = "gpt"\n',
    'mcp_servers."teamlead" = { command = "old" }\nmodel = "gpt"\n',
    'mcp_servers = {}\nmodel = "gpt"\n',
  ]) {
    const updated = updateCodexToml(raw, block)
    assert.doesNotMatch(updated, /--old|command = "old"/u)
    assert.match(updated, /^model = "gpt"$/mu)
    assert.equal((updated.match(/^\[mcp_servers\.teamlead\]$/gmu) ?? []).length, 1)
    assert.equal(updateCodexToml(updated, block), updated)
  }
  for (const value of ['{ other = { command = "x" } }', '[]', '"invalid"', '42']) {
    assert.throws(
      () => updateCodexToml(`mcp_servers = ${value}\n`, block),
      /mcp_servers 内联值不是空表/u,
      `accepted unsafe root value ${value}`,
    )
  }
})

test('CRLF is preserved when migrating legacy instructions', () => {
  const raw = `before\r\n\r\n## teamlead Scheduling\r\nold\r\n\r\n## Other\r\nkeep\r\n`
  const updated = updateInstructions(raw, '\r\n')
  assert.ok(updated.includes('\r\n'))
  assert.doesNotMatch(updated, /(?<!\r)\n/u)
  assert.match(updated, /## Other\r\nkeep/u)
})

test('MSYS HOME and CODEX_HOME resolve to real Windows drives', () => {
  assert.equal(resolveHostPath('/c/Users/alice', { platform: 'win32' }), 'C:\\Users\\alice')
  assert.equal(resolveHostPath('/d/work/team lead', { platform: 'win32' }), 'D:\\work\\team lead')
  assert.throws(() => resolveHostPath('/home/alice', { platform: 'win32' }), /MSYS/u)
  const paths = resolveSetupPaths({}, { HOME: '/c/Users/alice', CODEX_HOME: '/c/Users/alice/.codex', USERPROFILE: 'D:\\wrong' }, { platform: 'win32' })
  assert.equal(paths.codex.config, 'C:\\Users\\alice\\.codex\\config.toml')
  assert.equal(paths.claude.config, 'C:\\Users\\alice\\.claude.json')
})

test('CLAUDE_CONFIG_DIR relocates both Claude config and instructions', () => {
  const configDir = path.resolve('isolated-claude-profile')
  const customJson = path.resolve('custom.json')
  const customDir = path.resolve('custom-dir')
  const paths = resolveSetupPaths({}, {
    HOME: path.resolve('home'),
    CLAUDE_CONFIG_DIR: configDir,
  })
  assert.equal(paths.claude.config, path.join(configDir, '.claude.json'))
  assert.equal(paths.claude.instructions, path.join(configDir, 'CLAUDE.md'))
  const explicit = resolveSetupPaths({ claudeJson: customJson, claudeDir: customDir }, {
    HOME: path.resolve('home'),
    CLAUDE_CONFIG_DIR: configDir,
  })
  assert.equal(explicit.claude.config, customJson)
  assert.equal(explicit.claude.instructions, path.join(customDir, 'CLAUDE.md'))
})

test('updateCodexToml appends a table to an empty file and preserves CRLF', () => {
  const appended = updateCodexToml('', '[mcp_servers.teamlead]\r\ncommand = "x"', '\r\n')
  assert.match(appended, /\[mcp_servers\.teamlead\]/u)
  const replaced = updateCodexToml('[mcp_servers.teamlead]\r\ncommand = "old"\r\n\r\n[other]\r\nx = 1\r\n', '[mcp_servers.teamlead]\r\ncommand = "new"', '\r\n')
  assert.match(replaced, /command = "new"/u)
  assert.match(replaced, /\[other\]/u)
  assert.doesNotMatch(replaced, /command = "old"/u)
})
