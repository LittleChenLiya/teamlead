import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import { IM_TEXT_LIMIT, feishuBotPayload, sendImReport, summarizeRun } from '../lib/im-notify.js'

/**
 * The IM entry is one POST to a bot webhook. These tests never reach the
 * network: each one starts a local server that records what arrived.
 */

async function withServer(t, handler) {
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, headers: req.headers, body })
      handler(req, res, received.at(-1))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  return { received, url: `http://127.0.0.1:${port}/hook` }
}

test('a summary names the run, the progress and the report body', () => {
  const text = summarizeRun({
    id: '20261214T100000-abcd',
    status: 'completed',
    goal: '把反馈归成三类',
    subtasks: [{ status: 'completed' }, { status: 'verified' }, { status: 'failed' }],
  }, { report: '报告正文', artifacts: ['deliverables/demo.html'] })

  assert.match(text, /completed · 2\/3/u)
  assert.match(text, /20261214T100000-abcd/u)
  assert.match(text, /把反馈归成三类/u)
  assert.match(text, /报告正文/u)
  assert.match(text, /deliverables\/demo\.html/u)
  assert.ok(text.length <= IM_TEXT_LIMIT)
})

test('a long report is cut to the limit instead of being rejected by the provider', () => {
  const text = summarizeRun({ id: 'r', status: 'completed', goal: 'g', subtasks: [] }, {
    report: 'x'.repeat(IM_TEXT_LIMIT * 3),
  })
  assert.ok(text.length <= IM_TEXT_LIMIT, `summary was ${text.length} characters`)
  assert.ok(text.endsWith('…'))
})

test('the payload is the Feishu custom-bot text shape', () => {
  assert.deepEqual(feishuBotPayload('hi'), { msg_type: 'text', content: { text: 'hi' } })
})

test('a successful post sends one JSON message to the webhook', async t => {
  const { received, url } = await withServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 0, msg: 'success' }))
  })

  const result = await sendImReport({ webhook: url, text: '跑完了' })
  assert.equal(result.ok, true)
  assert.equal(received.length, 1)
  assert.equal(received[0].method, 'POST')
  const payload = JSON.parse(received[0].body)
  assert.deepEqual(payload, { msg_type: 'text', content: { text: '跑完了' } })
})

test('a provider error code is reported without leaking the webhook', async t => {
  const { url } = await withServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 19024, msg: 'key not found' }))
  })

  const result = await sendImReport({ webhook: url, text: '跑完了' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 19024)
  assert.match(result.error, /19024/u)
  assert.ok(!result.error.includes('127.0.0.1'), 'the webhook URL carries the bot secret')
})

test('an HTTP failure is reported by status, not by body', async t => {
  const { url } = await withServer(t, (req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' })
    res.end('backend exploded')
  })
  const result = await sendImReport({ webhook: url, text: 'x' })
  assert.equal(result.ok, false)
  assert.equal(result.status, 500)
  assert.match(result.error, /HTTP 500/u)
})

test('a missing or malformed webhook is refused before any request', async () => {
  let called = false
  const fetchImpl = async () => { called = true; return new Response('{}') }
  assert.equal((await sendImReport({ webhook: '', text: 'x', fetchImpl })).ok, false)
  assert.equal((await sendImReport({ webhook: 'ftp://example.com', text: 'x', fetchImpl })).ok, false)
  assert.equal((await sendImReport({ webhook: 'https://example.com/hook', text: '  ', fetchImpl })).ok, false)
  assert.equal(called, false)
})

test('a transport error returns a reason and never throws', async () => {
  const result = await sendImReport({
    webhook: 'https://example.com/hook',
    text: 'x',
    fetchImpl: async () => { throw new TypeError('fetch failed') },
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /IM 推送失败/u)
})
