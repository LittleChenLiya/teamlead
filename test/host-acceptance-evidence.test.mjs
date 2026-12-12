import assert from 'node:assert/strict'
import test from 'node:test'

import {
  containsConfigBlock,
  hostFailureReason,
  hostProcessSucceeded,
  isSuccessfulCall,
  parseHostToolCalls,
  redactEvidence,
  runIdFromCall,
  validateHostDiscovery,
  validateStatusCall,
} from '../scripts/host-acceptance-evidence.mjs'

const runResult = {
  content: [{ type: 'text', text: 'run 20261206T120000-abc completed' }],
  structuredContent: { run: { id: '20261206T120000-abc', status: 'completed' } },
}

test('Codex accepts only completed MCP item events and preserves arguments', () => {
  const events = [
    { type: 'item.started', item: { id: 'a', type: 'mcp_tool_call', server: 'teamlead', tool: 'teamlead_run', arguments: { goal: 'x' }, status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'a', type: 'mcp_tool_call', server: 'teamlead', tool: 'teamlead_run', arguments: { goal: 'x' }, status: 'completed', result: runResult } },
    { type: 'item.completed', item: { id: 'b', type: 'mcp_tool_call', server: 'other', tool: 'teamlead_list', status: 'completed', result: {} } },
  ]
  const calls = parseHostToolCalls('codex', events.map(event => JSON.stringify(event)).join('\n'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tool, 'teamlead_run')
  assert.deepEqual(calls[0].arguments, { goal: 'x' })
  assert.equal(isSuccessfulCall(calls[0]), true)
  assert.equal(runIdFromCall(calls[0]), '20261206T120000-abc')
})

test('Claude tool_use without a matching tool_result is pending, not success', () => {
  const events = [{
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__teamlead__teamlead_list', input: { limit: 1 } }] },
  }]
  const calls = parseHostToolCalls('claude', events.map(JSON.stringify).join('\n'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].status, 'pending')
  assert.equal(isSuccessfulCall(calls[0]), false)
})

test('Claude pairs results by tool_use_id and rejects errors and wrong ids', () => {
  const events = [
    { message: { content: [
      { type: 'tool_use', id: 'tu1', name: 'mcp__teamlead__teamlead_status', input: { runId: 'run-a' } },
      { type: 'tool_use', id: 'tu2', name: 'mcp__teamlead__teamlead_status', input: { runId: 'run-b' } },
    ] } },
    { message: { content: [
      { type: 'tool_result', tool_use_id: 'tu1', is_error: false, content: [{ type: 'text', text: 'run run-a completed' }], structuredContent: { run: { id: 'run-a', status: 'completed' } } },
      { type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: [{ type: 'text', text: 'boom' }] },
    ] } },
  ]
  const calls = parseHostToolCalls('claude', events.map(JSON.stringify).join('\n'))
  assert.equal(calls.length, 2)
  assert.equal(validateStatusCall(calls[0], 'run-a').ok, true)
  assert.equal(validateStatusCall(calls[0], 'run-b').ok, false)
  assert.equal(isSuccessfulCall(calls[1]), false)
})

test('status validation binds the same run id in arguments and result', () => {
  const ok = {
    status: 'completed',
    arguments: { runId: 'run-a' },
    result: { structured_content: { run: { id: 'run-a', status: 'completed' } } },
  }
  assert.equal(validateStatusCall(ok, 'run-a').ok, true)
  assert.match(validateStatusCall(ok, 'run-b').reason, /different runId/u)
  assert.equal(validateStatusCall({ ...ok, result: { structuredContent: { run: { id: 'run-a', status: 'running' } } } }, 'run-a').ok, false)
  assert.equal(validateStatusCall({ ...ok, arguments: {} }, 'run-a').ok, false)
  assert.equal(validateStatusCall({ ...ok, result: { content: [{ type: 'text', text: 'run run-a running' }] } }, 'run-a').ok, false)
})

test('host process must exit cleanly without timeout or signal', () => {
  assert.equal(hostProcessSucceeded({ code: 0, signal: null, timedOut: false }), true)
  assert.equal(hostProcessSucceeded({ code: 1, signal: null, timedOut: false }), false)
  assert.equal(hostProcessSucceeded({ code: 0, signal: 'SIGKILL', timedOut: true }), false)
  assert.equal(hostProcessSucceeded({ code: null, error: new Error('ENOENT') }), false)
})

test('Codex gateway failures are classified from model request output', () => {
  const result = {
    code: 1,
    timedOut: false,
    stdout: JSON.stringify({ type: 'error', message: 'Reconnecting 1/5 (unexpected status 502 Bad Gateway, url: http://127.0.0.1:57321/gw/codex/v1/responses?secret=first)' })
      + '\n' + JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 502 Bad Gateway: Unknown error, url: http://127.0.0.1:57321/gw/codex/v1/responses?secret=last' } })
      + '\n' + JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', error: 'unexpected status 403 Forbidden, url: https://minutes.example/mcp' } }),
    stderr: 'ERROR other MCP worker: unexpected status 403 Forbidden, url: https://minutes.example/mcp',
  }
  const reason = hostFailureReason('codex', result)
  assert.match(reason, /HTTP 502/u)
  assert.match(reason, /127\.0\.0\.1:57321\/gw\/codex\/v1\/responses/u)
  assert.doesNotMatch(reason, /secret=first|secret=last/u)
  assert.doesNotMatch(reason, /minutes\.example|HTTP 403/u)
  assert.match(hostFailureReason('codex', { ...result, timedOut: true }), /timed out after 900s/u)
  assert.match(hostFailureReason('claude', result), /host process failed \(exit 1/u)
})

test('preserved config block comparison accepts CRLF and rejects changed values', () => {
  const block = '[mcp_servers.other]\ncommand = "node"\nargs = ["--version"]\n'
  assert.equal(containsConfigBlock(`model = "x"\r\n\r\n${block.replaceAll('\n', '\r\n')}`, block), true)
  assert.equal(containsConfigBlock(block.replace('node', 'changed'), block), false)
})

test('host discovery health must belong to the teamlead entry', () => {
  assert.equal(validateHostDiscovery('claude', 'other: √ Connected\nteamlead: √ Connected').ok, true)
  assert.equal(validateHostDiscovery('claude', 'other: √ Connected\nteamlead: × Failed').ok, false)
  assert.equal(validateHostDiscovery('claude', 'teamlead: Not connected').ok, false)
  assert.equal(validateHostDiscovery('claude', 'teamlead: Disconnected').ok, false)
  assert.equal(validateHostDiscovery('claude', 'other: √ Connected').ok, false)
  assert.equal(validateHostDiscovery('codex', 'teamlead\nenabled: true').ok, true)
  assert.equal(validateHostDiscovery('codex', 'teamlead\nenabled: false').ok, false)
  assert.equal(validateHostDiscovery('codex', 'teamlead\nenabled: false\ndisabled').ok, false)
})

test('evidence redaction handles JSON, TOML and environment assignments', () => {
  const raw = `config.toml: api_key = "sk-secret"\nOPENAI_API_KEY=sk-other\n{"refresh_token":"refresh-secret","OPENAI_API_KEY":"sk-json","ok":true}\nAuthorization: Bearer abc.def`
  const clean = redactEvidence(raw)
  assert.ok(!clean.includes('sk-secret'))
  assert.ok(!clean.includes('sk-other'))
  assert.ok(!clean.includes('sk-json'))
  assert.ok(!clean.includes('refresh-secret'))
  assert.ok(!clean.includes('abc.def'))
  assert.match(clean, /"ok":true/u)
})
