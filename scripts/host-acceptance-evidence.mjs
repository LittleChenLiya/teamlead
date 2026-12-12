/** Pure evidence parsing/validation helpers for acceptance-host-mcp.mjs. */

function textContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (typeof block === 'string') return block
    if (block?.type === 'text') return block.text ?? ''
    return ''
  }).join('\n')
}

export function callText(call) {
  return textContent(call?.result?.content)
}

export function runIdFromCall(call) {
  const structured = call?.result?.structured_content?.run
    ?? call?.result?.structuredContent?.run
    ?? null
  if (structured?.id) return structured.id
  return /run\s+([A-Za-z0-9._-]+)/u.exec(callText(call))?.[1] ?? null
}

/** Parse only completed Codex MCP events; started events are not evidence. */
function parseCodex(events) {
  const calls = []
  for (const event of events) {
    const item = event?.type === 'item.completed' ? event.item : null
    if (item?.type !== 'mcp_tool_call' || item.server !== 'teamlead') continue
    calls.push({
      id: item.id ?? item.call_id ?? null,
      tool: item.tool,
      arguments: item.arguments ?? {},
      status: item.status ?? (item.error ? 'failed' : 'completed'),
      error: item.error ?? null,
      result: item.result ?? null,
    })
  }
  return calls
}

/**
 * Match Claude tool_use requests to tool_result blocks by id. A request alone
 * is pending, never a successful call. Output must use stream-json so both
 * sides are present.
 */
function parseClaude(events) {
  const requests = new Map()
  const results = new Map()
  for (const event of events) {
    const content = event?.message?.content ?? event?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'tool_use' && typeof block.name === 'string'
        && block.name.startsWith('mcp__teamlead__')) {
        requests.set(block.id, {
          id: block.id,
          tool: block.name.replace('mcp__teamlead__', ''),
          arguments: block.input ?? {},
          status: 'pending',
          error: null,
          result: null,
        })
      }
      if (block?.type === 'tool_result' && block.tool_use_id) {
        results.set(block.tool_use_id, block)
      }
    }
  }
  for (const [id, call] of requests) {
    const result = results.get(id)
    if (!result) {
      call.error = 'no matching tool_result'
      continue
    }
    const failed = Boolean(result.is_error)
    call.status = failed ? 'failed' : 'completed'
    call.error = failed ? textContent(result.content).slice(-1000) || 'tool returned is_error' : null
    call.result = {
      content: result.content ?? [],
      isError: failed,
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
    }
  }
  return [...requests.values()]
}

export function parseHostToolCalls(host, stdout) {
  const events = []
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    if (!line.trim().startsWith('{')) continue
    try { events.push(JSON.parse(line)) } catch { /* CLI logs are not JSONL events */ }
  }
  return host === 'codex' ? parseCodex(events) : parseClaude(events)
}

export function isSuccessfulCall(call) {
  return call?.status === 'completed'
    && !call.error
    && !call.result?.isError
    && call.result != null
}

export function hostProcessSucceeded(result) {
  return result?.code === 0 && !result.error && !result.timedOut && !result.signal
}

/** Explain host/model transport failures without blaming teamlead MCP. */
export function hostFailureReason(host, result, timeoutSeconds = 900) {
  if (result?.timedOut) return `host timed out after ${timeoutSeconds}s`
  if (host === 'codex') {
    // Only structured host turn errors are model-request evidence. MCP
    // transport errors commonly live on stderr and may use similar wording.
    const messages = String(result?.stdout ?? '').split(/\r?\n/u).flatMap(line => {
      if (!line.trim().startsWith('{')) return []
      try {
        const event = JSON.parse(line)
        if (!['error', 'turn.failed'].includes(event?.type)) return []
        return [event.message ?? event.error?.message ?? '']
      } catch {
        return []
      }
    })
    let failure = null
    for (const message of messages) {
      for (const match of String(message).matchAll(/unexpected status\s+(\d{3})\s+[^"\n]*?url:\s*([^"\s)]+)/giu)) {
        try {
          const url = new URL(match[2])
          if (!/\/(?:responses|chat\/completions)$/u.test(url.pathname)) continue
          failure = { status: match[1], endpoint: `${url.origin}${url.pathname}` }
        } catch {
          // Ignore non-URL text; it cannot be attributed to a model endpoint.
        }
      }
    }
    if (failure) {
      return `Codex model gateway/upstream returned HTTP ${failure.status} at ${failure.endpoint}; no successful host MCP call was evidenced`
    }
  }
  return `host process failed (exit ${result?.code}, signal ${result?.signal ?? 'none'}): ${result?.error?.message ?? ''}`
}

/** A status read must refer to the same run and carry proof of its state. */
export function validateStatusCall(call, runId) {
  if (!isSuccessfulCall(call)) return { ok: false, reason: 'status tool did not succeed' }
  if (call.arguments?.runId !== runId) return { ok: false, reason: 'status call used a different runId' }
  const structured = call.result?.structured_content?.run
    ?? call.result?.structuredContent?.run
    ?? null
  if (structured) {
    if (structured.id !== runId) return { ok: false, reason: 'status result belongs to another run' }
    if (structured.status !== 'completed') return { ok: false, reason: `status result is ${structured.status}` }
    return { ok: true }
  }
  const text = callText(call)
  const escaped = runId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  if (!new RegExp(`run\\s+${escaped}\\s+completed`, 'u').test(text)) {
    return { ok: false, reason: 'status result does not confirm this completed run' }
  }
  return { ok: true }
}

/** Compare a preserved TOML block independently of the file's CRLF style. */
export function containsConfigBlock(configText, block) {
  const normalize = text => String(text ?? '').replaceAll('\r\n', '\n')
  return normalize(configText).includes(normalize(block))
}

/** Discovery health must belong to teamlead, not another configured server. */
export function validateHostDiscovery(host, output) {
  const lines = String(output ?? '').split(/\r?\n/u)
  if (host === 'codex') {
    // `codex mcp get teamlead` queries only this server, so its indented
    // key/value fields are all relevant. Require the name and explicit state.
    const status = lines.filter(line => /\bteamlead\b|\b(?:enabled|disabled)\b/iu.test(line)).join('\n').slice(-1200)
    if (!/\bteamlead\b/iu.test(status)) return { ok: false, status, reason: 'host does not list teamlead' }
    const enabled = /^\s*enabled\s*:\s*true\s*$/imu.test(status)
      || (/\benabled\b/iu.test(status) && !/\bdisabled\b|\benabled\s*:\s*false/iu.test(status))
    if (!enabled) {
      return { ok: false, status, reason: 'Codex teamlead is not enabled' }
    }
    return { ok: true, status }
  }
  const start = lines.findIndex(line => /^teamlead\s*:/iu.test(line))
  if (start < 0) return { ok: false, status: '', reason: 'host does not list teamlead' }
  const block = []
  for (let index = start; index < lines.length; index += 1) {
    // `claude mcp list` starts each service at column zero; wrapped command
    // and status lines belong to the current entry.
    if (index > start && /^[A-Za-z0-9_.-]+\s*:/u.test(lines[index])) break
    block.push(lines[index])
  }
  const status = block.join('\n').slice(-1200)
  if (!status) return { ok: false, status, reason: 'host does not list teamlead' }
  if (host === 'claude') {
    const healthy = /[√✓]\s*connected|\bconnected\b/iu.test(status)
      && !/\bnot\s+connected|\bdisconnected|\bfailed|\berror\b/iu.test(status)
    if (!healthy) return { ok: false, status, reason: 'Claude teamlead is not connected' }
    return { ok: true, status }
  }
  return { ok: false, status, reason: 'unsupported host' }
}

/** Remove credentials from logs and assertion errors before they are saved. */
export function redactEvidence(text) {
  return String(text ?? '')
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"']+/giu, '$1<redacted>')
    .replace(/("[^"]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|secret|password)[^"]*"\s*:\s*")[^"]*"/giu, '$1<redacted>"')
    .replace(/([A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*)[^\s"']+/gu, '$1<redacted>')
    .replace(/(\b[A-Za-z0-9_.-]*(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret|password)[A-Za-z0-9_.-]*\s*=\s*)("(?:\\.|[^"])*"|'[^']*'|[^\s#]+)/giu, '$1"<redacted>"')
    .replace(/(\b[A-Za-z0-9_.-]*(?:api|auth|access|refresh)[_-]?(?:key|token|secret|password)[A-Za-z0-9_.-]*\s*=\s*)("(?:\\.|[^"])*"|'[^']*'|[^\s#]+)/giu, '$1"<redacted>"')
}
