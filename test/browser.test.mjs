import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  BROWSER_CANDIDATES,
  ENUMERATE_ELEMENTS,
  PageSession,
  attachBrowser,
  discoverEndpoint,
  findBrowserExecutable,
  launchBrowser,
  openBrowser,
} from '../lib/browser.js'

const runningOnWindows = process.platform === 'win32'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Fail instead of hanging when a timeout branch disappears: the guarded promise
 * is expected to reject on its own long before the guard fires.
 */
function within(promise, timeoutMs, label) {
  let timer
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${timeoutMs}ms`)), timeoutMs)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

/**
 * These tests never start a browser. A fake `fetch` answers `/json/version`, a
 * fake `WebSocket` speaks just enough CDP to open a connection, and a shell
 * script stands in for the executable when a real child process is needed, so
 * every failure branch can be produced on purpose instead of waited for.
 */

function createFakeWebSocket({ autoOpen = true, autoFail = false, responder = () => [] } = {}) {
  const sockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.listeners = new Map()
      sockets.push(this)
      if (autoOpen) setTimeout(() => this.open(), 0)
      else if (autoFail) setTimeout(() => this.emit('error', {}), 0)
    }

    addEventListener(type, listener, options = {}) {
      const entries = this.listeners.get(type) ?? []
      entries.push({ listener, once: options?.once === true })
      this.listeners.set(type, entries)
    }

    removeEventListener(type, listener) {
      const entries = this.listeners.get(type) ?? []
      this.listeners.set(type, entries.filter(entry => entry.listener !== listener))
    }

    open() {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.emit('open', {})
    }

    send(text) {
      if (this.readyState !== 1) throw new Error('the fake socket is not open')
      const frame = JSON.parse(text)
      this.sent.push(frame)
      for (const reply of responder(frame, this) ?? []) {
        setTimeout(() => this.emit('message', { data: typeof reply === 'string' ? reply : JSON.stringify(reply) }), 0)
      }
    }

    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', {})
    }

    emit(type, event) {
      const entries = [...(this.listeners.get(type) ?? [])]
      for (const entry of entries) {
        if (entry.once) this.removeEventListener(type, entry.listener)
        entry.listener(event)
      }
    }
  }
  return { FakeWebSocket, sockets }
}

function defaultResult(frame) {
  if (frame.method === 'Target.getTargets') {
    return { targetInfos: [{ targetId: 'target-existing', type: 'page', url: 'https://example.test/' }] }
  }
  if (frame.method === 'Target.createTarget') return { targetId: 'target-new' }
  if (frame.method === 'Target.attachToTarget') return { sessionId: 'session-1' }
  if (frame.method === 'Runtime.evaluate') {
    const expression = String(frame.params?.expression ?? '')
    if (expression === 'document.readyState') return { result: { value: 'complete' } }
    if (expression === 'location.href') return { result: { value: 'https://example.test/' } }
    if (expression === 'document.title') return { result: { value: 'Example page' } }
    if (expression === ENUMERATE_ELEMENTS) return { result: { value: { elements: [] } } }
    if (expression.includes('data-dsh-el')) {
      return { result: { value: { x: 10.4, y: 20.6, width: 100, height: 40 } } }
    }
    if (expression.includes('classifyHumanGate')) return { result: { value: null } }
    if (expression.includes('innerWidth')) return { result: { value: { width: 1280, height: 900 } } }
    return { result: { value: true } }
  }
  return {}
}

/** A responder whose behaviour a test can change after the handshake finished. */
function mutableResponder() {
  const silent = new Set()
  const overrides = new Map()
  const responder = frame => {
    if (silent.has(frame.method)) return []
    const override = overrides.get(frame.method)
    if (override) return override(frame)
    return [{ id: frame.id, result: defaultResult(frame) }]
  }
  return { responder, silent, overrides }
}

async function withFakeBrowser(options, run) {
  const { FakeWebSocket, sockets } = createFakeWebSocket(options)
  const previousFetch = globalThis.fetch
  const previousWebSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/fake',
      Browser: 'FakeChrome/999',
    }),
  })
  globalThis.WebSocket = FakeWebSocket
  try {
    return await run({ sockets })
  } finally {
    globalThis.fetch = previousFetch
    globalThis.WebSocket = previousWebSocket
    for (const socket of sockets) {
      try {
        socket.close()
      } catch {
        // A test may replace close() to exercise the guard around it.
      }
    }
  }
}

/** A stand-in for `CdpConnection` when only one `PageSession` is under test. */
function pageConnection(handler = () => ({})) {
  const calls = []
  return {
    calls,
    send(method, params = {}, options = {}) {
      calls.push({ method, params, options })
      const value = handler(method, params, options)
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value)
    },
  }
}

test('findBrowserExecutable only returns a path that exists and follows the platform list', () => {
  assert.equal(findBrowserExecutable({ exists: () => false }), null)
  assert.equal(findBrowserExecutable({ explicit: '/opt/chrome', exists: () => false }), null)
  assert.equal(
    findBrowserExecutable({ explicit: '/opt/chrome', exists: file => file === path.resolve('/opt/chrome') }),
    path.resolve('/opt/chrome'),
  )
  assert.equal(
    findBrowserExecutable({ env: { DSH_BROWSER_PATH: '/opt/edge' }, exists: file => file === path.resolve('/opt/edge') }),
    path.resolve('/opt/edge'),
  )
  assert.equal(
    findBrowserExecutable({ explicit: '   ', platform: 'linux', exists: () => true }),
    BROWSER_CANDIDATES.find(entry => entry.startsWith('/')),
  )
  assert.equal(
    findBrowserExecutable({ platform: 'win32', exists: file => file.endsWith('msedge.exe') && file.includes('x86') }),
    BROWSER_CANDIDATES.find(entry => entry.includes('(x86)') && entry.endsWith('msedge.exe')),
  )
})

test('discoverEndpoint explains an unreachable port and a reply without a websocket url', async () => {
  const previousFetch = globalThis.fetch
  const respond = json => async () => json
  try {
    globalThis.fetch = respond({ ok: false, status: 500 })
    await assert.rejects(discoverEndpoint(9222), /no DevTools endpoint on 127\.0\.0\.1:9222 \(HTTP 500\)/)

    globalThis.fetch = respond({ ok: true, status: 200, json: async () => ({}) })
    await assert.rejects(discoverEndpoint(9222), /127\.0\.0\.1:9222 answered without a webSocketDebuggerUrl/)

    const url = 'ws://127.0.0.1:9222/devtools/browser/abc'
    globalThis.fetch = respond({ ok: true, status: 200, json: async () => ({ webSocketDebuggerUrl: url, Browser: 'HeadlessChrome/999' }) })
    assert.deepEqual(await discoverEndpoint(9222), { wsUrl: url, browser: 'HeadlessChrome/999', webSocketDebuggerUrl: url })
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('discoverEndpoint asks the version endpoint on the given port', async () => {
  const previousFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async url => {
    urls.push(url)
    return { ok: false, status: 503 }
  }
  try {
    await assert.rejects(discoverEndpoint(9222), /no DevTools endpoint on 127\.0\.0\.1:9222 \(HTTP 503\)/)
    assert.deepEqual(urls, ['http://127.0.0.1:9222/json/version'])
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('launchBrowser refuses to run without saying where to point it', async () => {
  await assert.rejects(
    launchBrowser({ executablePath: path.join(os.tmpdir(), 'dsh-no-such-browser-9317') }),
    /no Chromium-family browser found; set runtime\.browser\.executablePath \(or DSH_BROWSER_PATH\)/,
  )
})

test('init enables the domains and only overrides the viewport when asked', async () => {
  const connection = pageConnection()
  await new PageSession(connection, 'session-1', 'target-1').init({ width: 800, height: 600 })
  assert.deepEqual(connection.calls.map(call => call.method), [
    'Page.enable',
    'Runtime.enable',
    'Emulation.setDeviceMetricsOverride',
  ])
  assert.deepEqual(connection.calls[2].params, { width: 800, height: 600, deviceScaleFactor: 1, mobile: false })
  assert.equal(connection.calls[0].options.sessionId, 'session-1')

  const attached = pageConnection()
  await new PageSession(attached, 'session-2', 'target-2').init({ emulateViewport: false })
  assert.deepEqual(attached.calls.map(call => call.method), ['Page.enable', 'Runtime.enable'])
})

test('goto sends the url, waits for the document, and reports where it landed', async () => {
  const connection = pageConnection((method, params) => {
    if (method === 'Runtime.evaluate') {
      if (params.expression === 'document.readyState') return { result: { value: 'complete' } }
      if (params.expression === 'location.href') return { result: { value: 'https://example.test/final' } }
      return { result: { value: 'Final title' } }
    }
    return {}
  })
  const landed = await new PageSession(connection, 'session-1', 'target-1').goto('https://example.test/start')
  assert.deepEqual(landed, { url: 'https://example.test/final', title: 'Final title' })
  assert.deepEqual(connection.calls[0].params, { url: 'https://example.test/start' })
})

test('goto reports the navigation error instead of pretending to load', async () => {
  const connection = pageConnection(method => (method === 'Page.navigate' ? { errorText: 'net::ERR_NAME_NOT_RESOLVED' } : {}))
  await assert.rejects(
    new PageSession(connection, 'session-1', 'target-1').goto('https://nope.test/'),
    /navigation to https:\/\/nope\.test\/ failed: net::ERR_NAME_NOT_RESOLVED/,
  )
})

test('evaluate surfaces the first line of a page exception, with or without a description', async () => {
  const described = pageConnection(() => ({
    exceptionDetails: { exception: { description: 'Error: boom\n    at <anonymous>:1:1' } },
  }))
  await assert.rejects(
    new PageSession(described, 'session-1', 'target-1').evaluate('boom()'),
    error => error.message === 'page script threw: Error: boom',
  )

  const bare = pageConnection(() => ({ exceptionDetails: { text: 'Uncaught' } }))
  await assert.rejects(
    new PageSession(bare, 'session-1', 'target-1').evaluate('boom()'),
    error => error.message === 'page script threw: Uncaught',
  )
})

test('elements and humanGate run the shared page expressions', async () => {
  const payload = { url: 'https://example.test/', elements: [{ index: 0, name: 'Go' }] }
  const verdict = { kind: 'login-required', label: 'a sign-in the page is waiting for', matched: '登录' }
  const connection = pageConnection(method => ({ result: { value: payload } }))
  const page = new PageSession(connection, 'session-1', 'target-1')
  assert.deepEqual(await page.elements(), payload)
  assert.equal(connection.calls[0].params.expression, ENUMERATE_ELEMENTS)

  const gated = pageConnection(() => ({ result: { value: verdict } }))
  assert.deepEqual(await new PageSession(gated, 'session-1', 'target-1').humanGate(), verdict)
  assert.match(gated.calls[0].params.expression, /classifyHumanGate/)
})

test('clickIndex refuses an index that is no longer on the page', async () => {
  const connection = pageConnection(() => ({ result: { value: null } }))
  await assert.rejects(
    new PageSession(connection, 'session-1', 'target-1').clickIndex(7),
    error => error.message === 'element index 7 is no longer on the page; list the elements again',
  )
})

test('clickIndex and clickAt dispatch a real press and release', async () => {
  const connection = pageConnection((method) => {
    if (method === 'Runtime.evaluate') {
      return { result: { value: { x: 10.4, y: 20.6, width: 100, height: 40 } } }
    }
    return {}
  })
  const page = new PageSession(connection, 'session-1', 'target-1')
  assert.deepEqual(await page.clickAt({ x: 1.2, y: 3.8 }), { x: 1, y: 4, box: null })
  assert.deepEqual(await page.clickIndex(3), {
    x: 10,
    y: 21,
    box: { x: 10.4, y: 20.6, width: 100, height: 40 },
  })
  const events = connection.calls
    .filter(call => call.method === 'Input.dispatchMouseEvent')
    .map(call => call.params.type)
  assert.deepEqual(events, [
    'mouseMoved', 'mousePressed', 'mouseReleased',
    'mouseMoved', 'mousePressed', 'mouseReleased',
  ])
})

test('typeInto inserts text through the input pipeline and pressEnter uses the Enter key code', async () => {
  const connection = pageConnection()
  const page = new PageSession(connection, 'session-1', 'target-1')
  assert.deepEqual(await page.typeInto({ text: 'hello' }), { index: null, inserted: 5, submit: false })
  assert.deepEqual(await page.typeInto({ text: 'hi', submit: true }), { index: null, inserted: 2, submit: true })
  await page.pressEnter()

  const inserted = connection.calls.filter(call => call.method === 'Input.insertText').map(call => call.params.text)
  assert.deepEqual(inserted, ['hello', 'hi'])
  const keys = connection.calls.filter(call => call.method === 'Input.dispatchKeyEvent')
  assert.deepEqual(keys.map(call => call.params.type), ['keyDown', 'keyUp', 'keyDown', 'keyUp'])
  assert.ok(keys.every(call => call.params.windowsVirtualKeyCode === 13 && call.params.code === 'Enter'))
})

test('screenshot writes the decoded png and reports the viewport', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-browser-shot-'))
  try {
    const connection = pageConnection(method => (method === 'Page.captureScreenshot'
      ? { data: Buffer.from('png-bytes').toString('base64') }
      : { result: { value: { width: 1280, height: 900 } } }))
    const file = path.join(dir, 'nested', 'shot.png')
    const result = await new PageSession(connection, 'session-1', 'target-1').screenshot({ path: file, fullPage: true })
    assert.deepEqual(result, { path: file, bytes: 9, width: 1280, height: 900 })
    assert.equal(await readFile(file, 'utf8'), 'png-bytes')
    const capture = connection.calls.find(call => call.method === 'Page.captureScreenshot')
    assert.equal(capture.params.captureBeyondViewport, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('waitFor covers sleep, a missing condition, a satisfied condition, and a timeout', async () => {
  const neverTrue = pageConnection(() => ({ result: { value: false } }))
  const page = new PageSession(neverTrue, 'session-1', 'target-1')
  assert.deepEqual(await page.waitFor({ sleepMs: 5 }), { waited: 5, condition: 'sleep' })
  await assert.rejects(page.waitFor(), /wait needs text, css, url_contains, or milliseconds/)
  await assert.rejects(
    within(page.waitFor({ text: 'never', timeoutMs: 30, intervalMs: 10 }), 1000, 'the waitFor timeout'),
    /waited 30ms and the condition never became true: Boolean\(/,
  )

  const satisfied = pageConnection(() => ({ result: { value: true } }))
  const waited = await new PageSession(satisfied, 'session-1', 'target-1').waitFor({ urlContains: 'example.test', timeoutMs: 100 })
  assert.equal(waited.condition, 'Boolean(location.href.includes("example.test"))')

  const loading = pageConnection(() => ({ result: { value: 'loading' } }))
  assert.equal(await new PageSession(loading, 'session-1', 'target-1').waitForIdle({ timeoutMs: 30 }), undefined)
  assert.ok(loading.calls.length > 1)
})

test('a call without a reply times out with the method name and the injected budget', async () => {
  const { responder, silent } = mutableResponder()
  await withFakeBrowser({ responder }, async () => {
    const browser = await attachBrowser({ port: 9222 })
    silent.add('Runtime.evaluate')
    await assert.rejects(
      within(browser.page.evaluate('1 + 1', { timeoutMs: 10 }), 1000, 'the send timeout'),
      error => error.message === 'Runtime.evaluate timed out after 10ms',
    )
    silent.clear()
  })
})

test('an error frame rejects with the method that caused it', async () => {
  const { responder, overrides } = mutableResponder()
  await withFakeBrowser({ responder }, async () => {
    const browser = await attachBrowser({ port: 9222 })
    overrides.set('Runtime.evaluate', frame => [{ id: frame.id, error: { message: 'boom' } }])
    await assert.rejects(
      browser.page.evaluate('1 + 1'),
      error => error.message === 'Runtime.evaluate: boom',
    )
  })
})

test('a not-open socket rejects before writing a frame', async () => {
  const { responder } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    const browser = await attachBrowser({ port: 9222 })
    const before = sockets[0].sent.length
    sockets[0].readyState = 0
    await assert.rejects(
      browser.page.evaluate('1 + 1'),
      error => error.message === 'the DevTools connection is not open (Runtime.evaluate)',
    )
    assert.equal(sockets[0].sent.length, before)
  })
})

test('closing the socket rejects every pending call and resolves closed()', async () => {
  const { responder, silent } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    const browser = await attachBrowser({ port: 9222 })
    silent.add('Runtime.evaluate')
    const first = browser.page.evaluate('1 + 1', { timeoutMs: 5000 })
    const second = browser.page.evaluate('2 + 2', { timeoutMs: 5000 })
    sockets[0].close()
    await assert.rejects(first, error => error.message === 'the DevTools connection closed')
    await assert.rejects(second, error => error.message === 'the DevTools connection closed')
    await browser.connection.closed()
    await assert.rejects(
      browser.page.evaluate('3 + 3'),
      error => error.message === 'the DevTools connection is not open (Runtime.evaluate)',
    )
  })
})

test('a failing socket rejects pending calls with the connection error', async () => {
  const { responder, silent } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    const browser = await attachBrowser({ port: 9222 })
    silent.add('Runtime.evaluate')
    const pending = browser.page.evaluate('1 + 1', { timeoutMs: 5000 })
    sockets[0].emit('error', {})
    await assert.rejects(pending, error => error.message === 'the DevTools connection failed')
    await browser.connection.closed()
  })
})

test('onEvent receives DevTools events, ignores malformed frames, and unsubscribes', async () => {
  const { responder } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    const browser = await attachBrowser({ port: 9222 })
    const seen = []
    const off = browser.connection.onEvent(message => seen.push(message.method))
    sockets[0].emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired', params: {} }) })
    assert.deepEqual(seen, ['Page.loadEventFired'])
    sockets[0].emit('message', { data: 'not json' })
    off()
    sockets[0].emit('message', { data: JSON.stringify({ method: 'Page.frameNavigated', params: {} }) })
    assert.deepEqual(seen, ['Page.loadEventFired'])
    await browser.close()
    assert.equal(sockets[0].readyState, 3)
  })
})

test('attachBrowser reuses the page the user already has open and leaves it open on close', async () => {
  const { responder } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    const browser = await attachBrowser({ port: 9222 })
    assert.equal(browser.mode, 'attach')
    assert.equal(browser.attachedUrl, 'https://example.test/')
    assert.equal(browser.createdTarget, false)
    assert.equal(browser.pid, null)
    assert.equal(browser.browser, 'FakeChrome/999')
    assert.equal(
      sockets[0].sent.some(frame => frame.method === 'Emulation.setDeviceMetricsOverride'),
      false,
      'an attached tab keeps the size the user gave it',
    )
    await browser.close()
    assert.equal(sockets[0].sent.some(frame => frame.method === 'Target.closeTarget'), false)
    assert.equal(sockets[0].readyState, 3)
  })
})

test('attachBrowser prefers the page the user is on over about:blank', async () => {
  const { responder, overrides } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    overrides.set('Target.getTargets', frame => [{
      id: frame.id,
      result: {
        targetInfos: [
          { targetId: 'target-blank', type: 'page', url: 'about:blank' },
          { targetId: 'target-https', type: 'page', url: 'https://example.test/' },
        ],
      },
    }])
    const browser = await attachBrowser({ port: 9222 })
    assert.equal(browser.createdTarget, false)
    const attach = sockets[0].sent.find(frame => frame.method === 'Target.attachToTarget')
    assert.equal(attach.params.targetId, 'target-https')
    await browser.close()
  })
})

test('attachBrowser creates a tab only when the browser has no page, then closes it', async () => {
  const { responder, overrides } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    overrides.set('Target.getTargets', frame => [{ id: frame.id, result: { targetInfos: [] } }])
    const browser = await attachBrowser({ port: 9222 })
    assert.equal(browser.createdTarget, true)
    assert.equal(browser.attachedUrl, 'https://example.test/')
    await browser.close()
    const closed = sockets[0].sent.filter(frame => frame.method === 'Target.closeTarget')
    assert.equal(closed.length, 1)
    assert.deepEqual(closed[0].params, { targetId: 'target-new' })
  })
})

test('connect times out with the injected budget and the endpoint it tried', async () => {
  const { responder } = mutableResponder()
  await withFakeBrowser({ responder, autoOpen: false }, async () => {
    await assert.rejects(
      within(attachBrowser({ port: 9222, timeoutMs: 10 }), 1000, 'the connect timeout'),
      /timed out after 10ms connecting to ws:\/\/127\.0\.0\.1:9222\/devtools\/browser\/fake/,
    )
  })
})

test('connect reports an endpoint that closes before it opens', async () => {
  const { responder } = mutableResponder()
  await withFakeBrowser({ responder, autoOpen: false, autoFail: true }, async () => {
    await assert.rejects(
      attachBrowser({ port: 9222, timeoutMs: 2000 }),
      /cannot reach the DevTools endpoint ws:\/\/127\.0\.0\.1:9222\/devtools\/browser\/fake/,
    )
  })
})

test('browser control says what is missing when Node has no global WebSocket', async () => {
  const previousFetch = globalThis.fetch
  const previousWebSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/fake' }),
  })
  globalThis.WebSocket = undefined
  try {
    await assert.rejects(
      attachBrowser({ port: 9222 }),
      /this Node version has no global WebSocket; zero-dependency browser control needs Node 22 or newer/,
    )
  } finally {
    globalThis.fetch = previousFetch
    globalThis.WebSocket = previousWebSocket
  }
})

async function writeFakeBrowser(dir, body) {
  const file = path.join(dir, 'fake-browser.sh')
  await writeFile(file, `#!/bin/sh\n${body}\n`)
  await chmod(file, 0o755)
  return file
}

const readProfileDir = `
dir=""
for a in "$@"; do
  case "$a" in
    --user-data-dir=*) dir="\${a#--user-data-dir=}" ;;
  esac
done
echo $$ > "$dir/browser.pid"
`

async function waitForDeath(pid, timeoutMs = 3000) {
  const started = Date.now()
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    if (Date.now() - started > timeoutMs) return false
    await sleep(25)
  }
}

test('a browser that exits before opening a port reports the exit code and stderr', async t => {
  if (runningOnWindows) return t.skip('the fake browser is a POSIX shell script')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-browser-exit-'))
  try {
    const executable = await writeFakeBrowser(dir, 'echo "fake-browser-crash" >&2\nexit 1')
    await assert.rejects(
      launchBrowser({ executablePath: executable, userDataDir: path.join(dir, 'profile'), timeoutMs: 3000 }),
      error => error.message.startsWith('the browser exited with code 1 before opening a debugging port')
        && error.message.includes('browser stderr: fake-browser-crash'),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a browser that never writes DevToolsActivePort times out and is killed', async t => {
  if (runningOnWindows) return t.skip('the fake browser is a POSIX shell script')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-browser-silent-'))
  const profile = path.join(dir, 'profile')
  try {
    const executable = await writeFakeBrowser(dir, `${readProfileDir}exec sleep 30`)
    await assert.rejects(
      within(
        launchBrowser({ executablePath: executable, userDataDir: profile, timeoutMs: 300 }),
        3000,
        'the launch timeout',
      ),
      /the browser did not open a debugging port within 300ms \(expected .*DevToolsActivePort\)/,
    )
    const pid = Number(await readFile(path.join(profile, 'browser.pid'), 'utf8'))
    assert.ok(pid > 0, 'the fake browser must have started')
    assert.equal(await waitForDeath(pid), true, 'a timed-out launch must kill the process it started')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('openBrowser launches, drives the launched browser, and closes the tab', async t => {
  if (runningOnWindows) return t.skip('the fake browser is a POSIX shell script')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-browser-launch-'))
  const profile = path.join(dir, 'profile')
  const { responder } = mutableResponder()
  try {
    const executable = await writeFakeBrowser(
      dir,
      `${readProfileDir}printf '9333\\n/devtools/browser/fake-endpoint\\n' > "$dir/DevToolsActivePort"\nexec sleep 30`,
    )
    await withFakeBrowser({ responder }, async ({ sockets }) => {
      const browser = await openBrowser({ executablePath: executable, userDataDir: profile, timeoutMs: 5000 })
      assert.equal(browser.mode, 'launch')
      assert.equal(browser.port, 9333)
      assert.equal(browser.executablePath, executable)
      assert.ok(browser.connection && browser.page, 'the launched browser exposes a live tab')
      assert.equal(browser.persistentProfile, true)
      assert.equal(browser.headless, true)
      assert.ok(browser.pid > 0)
      await browser.close()
      assert.ok(sockets[0].sent.some(frame => frame.method === 'Target.closeTarget'))
      assert.ok(sockets[0].sent.some(frame => frame.method === 'Browser.close'))
      assert.equal(sockets[0].readyState, 3)
    })
    const pid = Number(await readFile(path.join(profile, 'browser.pid'), 'utf8'))
    assert.equal(await waitForDeath(pid), true, 'closing the browser must kill the process it started')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('close tolerates a socket that is already shutting down', async () => {
  const { responder } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    const browser = await attachBrowser({ port: 9222 })
    sockets[0].close = () => {
      throw new Error('already closing')
    }
    assert.doesNotThrow(() => browser.connection.close())
  })
})

test('attachBrowser reports an unknown url as null instead of failing the attach', async () => {
  const { responder, overrides } = mutableResponder()
  await withFakeBrowser({ responder }, async () => {
    overrides.set('Runtime.evaluate', frame => [{ id: frame.id, error: { message: 'detached' } }])
    const browser = await attachBrowser({ port: 9222 })
    assert.equal(browser.attachedUrl, null)
  })
})

test('a tab that disappears before close does not break detaching', async () => {
  const { responder, overrides } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    overrides.set('Target.getTargets', frame => [{ id: frame.id, result: { targetInfos: [] } }])
    const browser = await attachBrowser({ port: 9222 })
    sockets[0].close()
    await assert.doesNotReject(browser.close())
  })
})

test('attachBrowser closes the socket when attaching the tab fails', async () => {
  const { responder, overrides } = mutableResponder()
  await withFakeBrowser({ responder }, async ({ sockets }) => {
    overrides.set('Target.attachToTarget', frame => [{ id: frame.id, error: { message: 'no such target' } }])
    await assert.rejects(attachBrowser({ port: 9222 }), error => error.message === 'Target.attachToTarget: no such target')
    assert.equal(sockets[0].readyState, 3, 'a failed attach must not leave the socket open')
  })
})

test('launchBrowser creates its own isolated profile when no directory is given', async t => {
  if (runningOnWindows) return t.skip('the fake browser is a POSIX shell script')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-browser-default-profile-'))
  try {
    const executable = await writeFakeBrowser(
      dir,
      `${readProfileDir}printf '9333\\n/devtools/browser/fake-endpoint\\n' > "$dir/DevToolsActivePort"\nexec sleep 30`,
    )
    const browser = await launchBrowser({ executablePath: executable, headless: false, timeoutMs: 5000 })
    try {
      assert.match(browser.userDataDir, /dsh-runtime-profile-/)
      assert.ok(existsSync(path.join(browser.userDataDir, 'DevToolsActivePort')))
      assert.equal(browser.port, 9333)
    } finally {
      await browser.close()
      await rm(browser.userDataDir, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('openBrowser kills the browser when the tab cannot be created', async t => {
  if (runningOnWindows) return t.skip('the fake browser is a POSIX shell script')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-browser-no-target-'))
  const profile = path.join(dir, 'profile')
  const { responder, overrides } = mutableResponder()
  try {
    const executable = await writeFakeBrowser(
      dir,
      `${readProfileDir}printf '9333\\n/devtools/browser/fake-endpoint\\n' > "$dir/DevToolsActivePort"\nexec sleep 30`,
    )
    await withFakeBrowser({ responder }, async () => {
      overrides.set('Target.createTarget', frame => [{ id: frame.id, error: { message: 'no target' } }])
      await assert.rejects(
        openBrowser({ executablePath: executable, userDataDir: profile, timeoutMs: 5000 }),
        error => error.message === 'Target.createTarget: no target',
      )
    })
    const pid = Number(await readFile(path.join(profile, 'browser.pid'), 'utf8'))
    assert.equal(await waitForDeath(pid), true, 'a failed open must not leave the browser running')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('openBrowser still releases the process when the tab and browser refuse to answer', async t => {
  if (runningOnWindows) return t.skip('the fake browser is a POSIX shell script')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-browser-close-'))
  const profile = path.join(dir, 'profile')
  const { responder } = mutableResponder()
  try {
    const executable = await writeFakeBrowser(
      dir,
      `${readProfileDir}printf '9333\\n/devtools/browser/fake-endpoint\\n' > "$dir/DevToolsActivePort"\nexec sleep 30`,
    )
    await withFakeBrowser({ responder }, async ({ sockets }) => {
      const browser = await openBrowser({ executablePath: executable, userDataDir: profile, timeoutMs: 5000 })
      sockets[0].close()
      await assert.doesNotReject(browser.close())
    })
    const pid = Number(await readFile(path.join(profile, 'browser.pid'), 'utf8'))
    assert.equal(await waitForDeath(pid), true, 'close must kill the browser even when the socket is gone')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
