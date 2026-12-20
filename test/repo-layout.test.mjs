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

/**
 * Just enough YAML to read the workflow's steps: list items under `steps:`,
 * scalar fields, and block scalars (`run: |`). A whole-file `includes()` check
 * would pass for a step that never runs or cannot fail the job.
 */
function workflowSteps(text) {
  const lines = text.split(/\r?\n/u)
  const steps = []
  let inSteps = false
  let stepsIndent = null
  let itemIndent = null
  let current = null
  const close = () => {
    if (current) steps.push(current)
    current = null
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim() || line.trim().startsWith('#')) continue
    const indent = line.match(/^\s*/u)[0].length
    if (!inSteps) {
      if (line.trim() === 'steps:') {
        inSteps = true
        stepsIndent = indent
      }
      continue
    }
    if (indent <= stepsIndent) {
      close()
      inSteps = false
      stepsIndent = null
      itemIndent = null
      continue
    }
    const item = line.match(/^(\s*)- (.*)$/u)
    if (item) {
      if (itemIndent === null) itemIndent = item[1].length
      if (item[1].length === itemIndent) {
        close()
        current = { fields: {} }
        const kv = item[2].match(/^([\w-]+):\s*(.*)$/u)
        if (kv) current.fields[kv[1]] = kv[2].trim()
      }
      continue
    }
    if (!current) continue
    const kv = line.trim().match(/^([\w-]+):\s*(.*)$/u)
    if (!kv) continue
    const [, key, value] = kv
    if (/^[|>][-+]?$/u.test(value)) {
      const block = []
      let next = index + 1
      for (; next < lines.length; next += 1) {
        const child = lines[next]
        if (!child.trim()) continue
        if (child.match(/^\s*/u)[0].length <= indent) break
        block.push(child.trim())
      }
      current.fields[key] = block.join('\n')
      index = next - 1
    } else {
      current.fields[key] = value.trim()
    }
  }
  close()
  return steps
}

test('npm run check runs the first-run evaluation', () => {
  // npm test no longer spawns the eval script (test/first-run-eval.test.mjs only
  // covers its cleanup helper), so `check` is the one place the five scenarios
  // run. Dropping this line would leave them unrun, which is why it is guarded.
  const check = pkg.scripts?.check ?? ''
  assert.match(check, /eval:first-run/u,
    `npm run check must run the deterministic eval gate; without it nothing runs the scenarios: ${check}`)
})

test('CI runs the documented gate from a step that can fail the job', async () => {
  const workflow = await readFile(path.join(packageRoot, '.github', 'workflows', 'test.yml'), 'utf8')
  const steps = workflowSteps(workflow).filter(step => step.fields.run)
  // A block scalar may hold several lines; the gate counts if any line runs it.
  const runsGate = step => (step.fields.run ?? '').split('\n').map(line => line.trim()).includes('npm run check')
  const gate = steps.filter(runsGate)
  assert.ok(gate.length > 0,
    `CI must run the command CONTRIBUTING tells contributors to run; it currently runs: ${steps.map(step => step.fields.run).join(' | ')}`)
  const isStrict = step => String(step.fields['continue-on-error'] ?? '').toLowerCase() !== 'true'
  const retriedId = step => step.fields.if?.match(/steps\.([\w-]+)\.outcome\s*==\s*'failure'/u)?.[1]
  const unconditional = gate.filter(step => step.fields.if === undefined)
  assert.ok(unconditional.length > 0,
    'at least one `npm run check` step must run on every build, not only as a retry')
  for (const step of unconditional) {
    if (isStrict(step)) continue
    assert.ok(step.fields.id,
      'a continue-on-error gate step must declare an id, otherwise the retry cannot reference it')
    const retry = gate.find(next => steps.indexOf(next) > steps.indexOf(step)
      && isStrict(next)
      && retriedId(next) === step.fields.id)
    assert.ok(retry,
      `a continue-on-error step needs a later strict step that reruns the gate and is gated on `
      + `steps.${step.fields.id}.outcome == 'failure'; otherwise a failure turns the job green`)
  }
})

test('README.md, README.en.md and README.zh.md document the eval and benchmark commands', async () => {
  // The other translations (ja / ko / es) are allowed to lag one release per
  // CONTRIBUTING.md; they are not asserted here so nobody assumes they are.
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
