/**
 * Backend connectivity checks shared by the CLI and MCP entry points.
 *
 * A missing login, a closed model gateway or an exhausted quota otherwise
 * surfaces minutes into a run as a failed subtask. The probe costs one short
 * model call. An unrecognised failure is only a warning: it is not proof that
 * the real run would fail, and blocking on it would create false negatives.
 *
 * @module teamlead/worker-preflight
 */
import { AGENT_PRESETS, createAgentCli } from './agent-cli.js'

/** The probe answer is one small JSON object; a slow model is still worth waiting for. */
export const PREFLIGHT_TIMEOUT_MS = 90 * 1000
export const PREFLIGHT_PROMPT = '这是一次连通性与指令格式检查。不要调用工具，不要读写文件；只输出 JSON：{"ok":true}'

/** The exact reply proves the backend can follow the planner's structured-output contract. */
export function preflightReplyValid(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, ''))
    return parsed?.ok === true
  } catch {
    return false
  }
}

/** Actionable first step per backend when the probe fails. */
const BACKEND_FIXES = {
  claude: '在终端运行 claude 完成登录，或设置 ANTHROPIC_API_KEY 后重试。',
  codex: '先打开 Codex++ 客户端并保持运行（它提供本地网关），或运行 codex login 登录。',
  opencode: '运行 opencode auth login 登录；免费额度用尽时等额度恢复，或换 --backend codex。',
}

/**
 * The failures worth stopping for, matched on what the CLI prints.
 *
 * Ordered by what the message is about: a 502 that also says "forbidden" is a
 * gateway problem, not a bad credential. Anything unmatched is a guess.
 */
const FAILURE_PATTERNS = [
  {
    kind: 'missing',
    pattern: /cannot run|not found|enoent|not recognized|不是内部或外部命令|无法将/u,
    reason: '找不到子 agent 命令',
  },
  {
    kind: 'gateway',
    pattern: /\b50[234]\b|upstream|bad gateway|econnrefused|connection refused|fetch failed|network error|socket hang up|econnreset/u,
    reason: '连不上子 agent 的模型网关',
  },
  {
    kind: 'auth',
    pattern: /\b40[13]\b|unauthorized|forbidden|not logged ?in|not authenticated|authentication|invalid api key|login required|please log ?in/u,
    reason: '子 agent 没有登录，或登录已失效',
  },
  {
    kind: 'quota',
    pattern: /quota|usage limit|rate limit|\b429\b|insufficient|exceeded your/u,
    reason: '子 agent 的额度用完了',
  },
]

/**
 * Classify a child's failure text into a cause a user can act on.
 *
 * @param {string} diagnostic - what the backend printed.
 * @returns {{ kind: string, reason: string } | null} cause, or null when unknown.
 */
export function classifyWorkerFailure(diagnostic) {
  const text = String(diagnostic ?? '').toLowerCase()
  if (!text) return null
  for (const entry of FAILURE_PATTERNS) {
    if (entry.pattern.test(text)) return { kind: entry.kind, reason: entry.reason }
  }
  return null
}

/**
 * A custom stdin/stdout command has no provider login or gateway for the
 * named-backend diagnostics to describe. This includes the env var, not only
 * the CLI flag, so an env-only custom command is not probed as Claude.
 */
export function hasCustomAgentCommand({ backend = null, agentCommand = null, env = process.env } = {}) {
  if (typeof agentCommand === 'string' && agentCommand.trim()) return true
  if (backend) return false
  if (typeof env.TEAMLEAD_AGENT === 'string' && env.TEAMLEAD_AGENT.trim()) return false
  return typeof env.TEAMLEAD_AGENT_COMMAND === 'string' && Boolean(env.TEAMLEAD_AGENT_COMMAND.trim())
}

/** First action to try for a named backend, independent of the failure text. */
export function backendHint(backend) {
  const known = backend && Object.hasOwn(AGENT_PRESETS, backend) ? backend : null
  return BACKEND_FIXES[known] ?? '运行 teamlead doctor 查看可用的子 agent 命令，用 --backend 指定一个。'
}

/**
 * Ask the backend one tiny question before a run is created.
 *
 * @param {object} [options]
 * @param {string | null} [options.backend] - named backend to probe.
 * @param {object} [options.preset] - backend descriptor instead of a name; used by tests.
 * @param {NodeJS.ProcessEnv} [options.env] - environment the child inherits.
 * @param {string} [options.cwd] - directory the probe child starts in.
 * @param {number} [options.timeoutMs] - probe timeout.
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{ ok: true } | { ok: false, kind: string, reason: string, hint: string, diagnostic: string } | { ok: null, diagnostic: string }>}
 */
export async function preflightWorker(options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  let agent = options.agent ?? null
  if (!agent) {
    try {
      agent = createAgentCli({
        backend: options.backend ?? null,
        preset: options.preset,
        env,
        cwd,
        timeoutMs: options.timeoutMs ?? PREFLIGHT_TIMEOUT_MS,
        log: options.log,
      })
    } catch (error) {
      return {
        ok: false,
        kind: 'missing',
        reason: error?.message ?? String(error),
        hint: backendHint(options.backend ?? null),
        diagnostic: '',
      }
    }
  }
  let handle
  try {
    handle = await agent.spawnChild({ prompt: PREFLIGHT_PROMPT, label: 'preflight', cwd })
  } catch (error) {
    return {
      ok: false,
      kind: 'missing',
      reason: `无法启动子 agent：${error?.message ?? String(error)}`,
      hint: backendHint(options.backend ?? null),
      diagnostic: '',
    }
  }
  try {
    const result = await handle.result
    if (result.stopReason === 'completed') {
      const text = Array.isArray(result.output)
        ? result.output.filter(part => part?.type === 'text').map(part => part.text).join('\n')
        : ''
      if (preflightReplyValid(text)) return { ok: true }
      return {
        ok: null,
        kind: 'format',
        diagnostic: `后端已响应，但没有按要求返回 {"ok":true}；将继续尝试正式规划。回复：${text.trim().slice(0, 200) || '(empty)'}`,
      }
    }
    const diagnostic = String(result.diagnostic ?? '').trim().slice(0, 500)
    const failure = classifyWorkerFailure(diagnostic)
    if (!failure) return { ok: null, diagnostic }
    return { ok: false, ...failure, hint: backendHint(options.backend ?? null), diagnostic }
  } finally {
    await handle.dispose()
  }
}

/** Render a blocked preflight as concise, actionable text for CLI or MCP. */
export function formatPreflightFailure(verdict) {
  if (!verdict || verdict.ok !== false) return ''
  const diagnostic = verdict.diagnostic ? `\n后端输出：${verdict.diagnostic}` : ''
  return `启动前检查未通过：${verdict.reason}\n${verdict.hint}${diagnostic}`
}
