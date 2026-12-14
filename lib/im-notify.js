/**
 * Send a finished run to an IM group.
 *
 * The DSH plugin answers inside the Feishu thread a question came from, but a
 * standalone `teamlead run` has no thread: whoever started it is in a terminal,
 * and the people who need the result are in a group chat. A Feishu custom-bot
 * webhook is the smallest thing that closes that gap: one HTTPS POST, no app
 * credentials, no SDK, no runtime dependency.
 *
 * The webhook URL carries the bot's secret, so it is never printed, never
 * included in an error, and never written to the run record. Only the HTTP
 * status and the provider's own code are reported, which is what an operator
 * needs to fix a wrong key without leaking it into a log.
 *
 * @module teamlead/im-notify
 */

/** Feishu rejects a text message over 20 KiB; this keeps the summary readable. */
export const IM_TEXT_LIMIT = 1500

const DEFAULT_TIMEOUT_MS = 8000

/**
 * Summarize one finished run for a chat message.
 *
 * @param {object} run - persisted run record.
 * @param {{ limit?: number, report?: string | null, artifacts?: string[] }} [options]
 * @returns {string} plain text, bounded to `limit` characters.
 */
export function summarizeRun(run, { limit = IM_TEXT_LIMIT, report = null, artifacts = [] } = {}) {
  const subtasks = Array.isArray(run?.subtasks) ? run.subtasks : []
  const done = subtasks.filter(item => item.status === 'completed' || item.status === 'verified').length
  const lines = [
    `teamlead ${run?.status ?? 'unknown'} · ${done}/${subtasks.length} 子任务完成`,
    `run ${run?.id ?? '(unknown)'}`,
  ]
  const goal = String(run?.goal ?? '').replace(/\s+/g, ' ').trim()
  if (goal) lines.push(`目标：${goal.length > 160 ? `${goal.slice(0, 159)}…` : goal}`)
  const body = typeof report === 'string' && report.trim() ? report.trim() : ''
  if (body) lines.push('', body.length > limit ? `${body.slice(0, limit - 1)}…` : body)
  if (artifacts.length > 0) lines.push('', `交付物：${artifacts.join('、')}`)
  if (run?.error) lines.push('', `原因：${run.error}`)
  const text = lines.join('\n')
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** The Feishu custom-bot text payload. */
export function feishuBotPayload(text) {
  return { msg_type: 'text', content: { text } }
}

/**
 * POST one summary to a webhook.
 *
 * @param {object} options
 * @param {string} options.webhook - bot webhook URL (secret; never logged).
 * @param {string} options.text - message body.
 * @param {typeof fetch} [options.fetchImpl] - injectable transport for tests.
 * @param {number} [options.timeoutMs] - per-request timeout.
 * @returns {Promise<{ ok: boolean, status: number | null, code: number | null, error?: string }>}
 *   `ok: false` carries a reason safe to print, never the URL.
 */
export async function sendImReport({
  webhook,
  text,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const url = typeof webhook === 'string' ? webhook.trim() : ''
  if (!url) return { ok: false, status: null, code: null, error: '没有配置 IM webhook' }
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, status: null, code: null, error: 'IM webhook 不是 http(s) 地址' }
  }
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, status: null, code: null, error: '消息内容为空' }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: null, code: null, error: '当前运行时没有 fetch' }
  }
  const body = JSON.stringify(feishuBotPayload(text.slice(0, IM_TEXT_LIMIT)))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
  timer.unref?.()
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body,
      signal: controller.signal,
    })
    let code = null
    try {
      const payload = await response.json()
      code = Number.isFinite(Number(payload?.code ?? payload?.StatusCode)) ? Number(payload.code ?? payload.StatusCode) : null
    } catch {
      // A bot endpoint always answers JSON; a non-JSON reply is reported by status alone.
    }
    if (!response.ok) {
      return { ok: false, status: response.status, code, error: `IM 接口返回 HTTP ${response.status}` }
    }
    if (code !== null && code !== 0) {
      return { ok: false, status: response.status, code, error: `IM 接口返回错误码 ${code}` }
    }
    return { ok: true, status: response.status, code }
  } catch (error) {
    const reason = controller.signal.aborted
      ? `IM 推送超时（${Math.round(timeoutMs / 1000)} 秒）`
      : `IM 推送失败：${error?.name ?? 'network error'}`
    return { ok: false, status: null, code: null, error: reason }
  } finally {
    clearTimeout(timer)
  }
}
