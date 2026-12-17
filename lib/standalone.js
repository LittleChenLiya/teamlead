/**
 * The orchestrator without a host.
 *
 * Everything below this module already works from injected collaborators
 * (`orchestrator.js` has no host imports), so the only thing a standalone run
 * needs is a place to write state, a way to start children, and a parent
 * identity. This file supplies those three and nothing else.
 *
 * @module teamlead/standalone
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { AGENT_PRESETS, createAgentCli, resolveAgentPreset } from './agent-cli.js'
import { corruptStateError, unknownRunError } from './errors.js'
import { createOrchestrator } from './orchestrator.js'
import { createStore } from './store.js'

/** Resolve the state root for a standalone run. */
export function resolveStandaloneStateDir(configured, env = process.env) {
  const value = typeof configured === 'string' ? configured.trim() : ''
  if (value) return path.resolve(value)
  const fromEnv = typeof env.TEAMLEAD_STATE_DIR === 'string' ? env.TEAMLEAD_STATE_DIR.trim() : ''
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(os.homedir(), '.teamlead', 'state')
}

/** Shapes that are credentials, not parts of a command line worth keeping. */
const SECRET_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{16,}/u,
  /\bghp_[A-Za-z0-9]{20,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/u,
  /\bAKIA[0-9A-Z]{12,}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
]

/**
 * Whether a command line carries something that is obviously a credential.
 * A run record is ordinary JSON on disk, so such a command is not persisted;
 * the resume path then asks for it again.
 */
export function looksLikeSecret(commandLine) {
  const text = String(commandLine ?? '')
  return SECRET_SHAPES.some(pattern => pattern.test(text))
}

/** A backend name a fresh process can resolve again, unlike an ad-hoc preset. */
function isNamedBackend(preset) {
  return Boolean(preset) && Object.hasOwn(AGENT_PRESETS, preset.name)
}

/**
 * The backend identity a configuration actually resolves to.
 *
 * Resolution order matches `createAgentCli`: an injected preset, then a custom
 * command line, then `backend` → TEAMLEAD_AGENT → TEAMLEAD_AGENT_COMMAND →
 * claude. Recording the *resolved* identity is what makes a resume work in a
 * shell that no longer exports the variable the run was started with.
 *
 * @param {object} [input]
 * @param {string | null} [input.backend] - explicitly requested backend name.
 * @param {string | null} [input.agentCommand] - explicitly requested command line.
 * @param {Record<string, string>} [input.env] - environment used for resolution.
 * @param {object | null} [input.preset] - injected descriptor (tests).
 * @returns {{ backend: string | null, agentCommand: string | null }}
 */
export function effectiveWorkerIdentity({
  backend = null,
  agentCommand = null,
  env = process.env,
  preset = null,
} = {}) {
  // A preset is a caller-owned descriptor; its name is the identity to keep.
  if (preset) return { backend: preset.name, agentCommand: null }
  if (typeof agentCommand === 'string' && agentCommand.trim()) {
    return { backend: null, agentCommand: agentCommand.trim() }
  }
  const resolved = resolveAgentPreset(backend, env)
  return isNamedBackend(resolved)
    ? { backend: resolved.name, agentCommand: null }
    : { backend: null, agentCommand: resolved.command }
}

/**
 * Merge one process's flags with the backend recorded on an earlier run.
 *
 * The explicit flag wins over the record, including across the two fields: a
 * recorded custom command is dropped by `--backend`, and a recorded backend is
 * dropped by `--agent-command`. Each replacement is logged, because a different
 * backend can answer unlike the one the plan was made for.
 *
 * @param {object} input
 * @param {object} [input.explicit] - what this invocation asked for.
 * @param {object | null} [input.saved] - `worker` from the run record.
 * @param {Record<string, string>} [input.env] - environment for env-key checks.
 * @param {object | null} [input.preset] - injected descriptor (tests).
 * @param {string} [input.runId] - id used in the actionable messages.
 * @param {boolean} [input.finished] - run is terminal; skip runtime-only warnings.
 * @param {(message: string) => void} [input.log]
 * @returns {{ backend: string | null, agentCommand: string | null, agentCommandSecret: boolean,
 *   model: string | null, cwd: string | null, envKeys: string[] }}
 */
export function selectWorker({
  explicit = {},
  saved = null,
  env = process.env,
  preset = null,
  runId = '',
  finished = false,
  log = () => {},
} = {}) {
  const asked = {
    backend: explicit.backend ?? null,
    agentCommand: explicit.agentCommand ?? null,
    model: explicit.model ?? null,
    cwd: explicit.cwd ?? null,
    envKeys: Array.isArray(explicit.envKeys) ? explicit.envKeys : [],
  }
  const recorded = saved && typeof saved === 'object' ? saved : null
  const recordedCommand = typeof recorded?.agentCommand === 'string' && recorded.agentCommand.trim()
    ? recorded.agentCommand.trim()
    : null
  const worker = {
    backend: null,
    agentCommand: null,
    agentCommandSecret: false,
    model: asked.model ?? recorded?.model ?? null,
    cwd: asked.cwd ?? recorded?.cwd ?? null,
    envKeys: asked.envKeys.length > 0
      ? asked.envKeys
      : (Array.isArray(recorded?.envKeys) ? recorded.envKeys.map(String) : []),
  }

  if (asked.agentCommand) {
    worker.agentCommand = asked.agentCommand
    worker.agentCommandSecret = looksLikeSecret(asked.agentCommand)
    if (recorded?.backend && !recordedCommand) {
      log(`--agent-command 覆盖了运行记录里的后端 ${recorded.backend}；这次改用手写命令`)
    } else if (recordedCommand && recordedCommand !== asked.agentCommand.trim()) {
      log('--agent-command 覆盖了运行记录里的自定义命令')
    }
  } else if (asked.backend) {
    worker.backend = asked.backend
    if (recordedCommand) {
      log(`--backend ${asked.backend} 覆盖了运行记录里的自定义 agent 命令；这次改用 ${asked.backend}`)
    } else if (recorded?.backend && recorded.backend !== asked.backend) {
      log(`--backend ${asked.backend} 覆盖了运行记录里的后端 ${recorded.backend}；新后端可能和原计划不一致`)
    }
  } else if (recorded?.agentCommandSecret === true && !finished) {
    const error = new Error(
      '这次 run 的 --agent-command 看起来含密钥，没有写进运行记录。'
      + `用 teamlead resume ${runId} --agent-command '<完整命令>' 重新提供后再恢复。`,
    )
    error.code = 'agent-command-required'
    throw error
  } else if (recordedCommand) {
    worker.agentCommand = recordedCommand
  } else {
    worker.backend = recorded?.backend ?? null
  }

  // A finished run only needs the answer already on disk; asking for secrets or
  // env values it will never use is noise.
  if (!finished) {
    const missing = worker.envKeys.filter(key => !(key in env))
    if (missing.length > 0) {
      log(`这次 run 启动时用 --agent-env 给过 ${missing.join('、')}，值不会写进运行记录，这次没有提供。`
        + `用 teamlead resume ${runId} --agent-env ${missing[0]}=值 重新提供，否则子 agent 可能缺这些变量`)
    }
  }
  return worker
}

/**
 * Build a runtime that runs without DSH.
 *
 * @param {object} options
 * @param {object} options.config - config already resolved by `resolveConfig`.
 * @param {string} [options.stateDir] - run state root; defaults to `~/.teamlead/state`.
 * @param {string} [options.cwd] - workspace the run belongs to.
 * @param {string} [options.backend] - agent CLI name (`claude`, `codex`).
 * @param {object} [options.preset] - backend descriptor instead of a name.
 * @param {string} [options.commandLine] - arbitrary command that reads the
 *   prompt on stdin and prints the answer; overrides the named backends.
 * @param {string} [options.model] - recorded with usage only.
 * @param {number} [options.childTimeoutMs] - hard kill for one child.
 * @param {string[]} [options.agentEnvKeys] - names passed with `--agent-env`;
 *   only the names are recorded, never the values.
 * @param {(message: string) => void} [options.log]
 */
export function createStandaloneRuntime(options = {}) {
  const requestedCwd = path.resolve(options.cwd ?? process.cwd())
  const stateDir = resolveStandaloneStateDir(options.stateDir, options.env ?? process.env)
  const log = options.log ?? (() => {})
  const config = { ...(options.config ?? {}), stateDir }
  const env = options.env ?? process.env
  // What this process was told on the command line. `null` means "not given
  // here", which is what lets a resume reuse the values the run recorded.
  const explicit = {
    backend: options.backend ?? null,
    agentCommand: options.commandLine ?? null,
    model: options.model ?? null,
    cwd: options.cwd ? path.resolve(options.cwd) : null,
    envKeys: Array.isArray(options.agentEnvKeys) ? [...options.agentEnvKeys] : [],
  }
  let cwd = requestedCwd
  const buildAgent = (worker, agentCwd) => createAgentCli({
    preset: options.preset,
    commandLine: worker.agentCommand ?? undefined,
    backend: worker.backend ?? null,
    model: worker.model ?? undefined,
    timeoutMs: options.childTimeoutMs,
    cwd: agentCwd,
    env: options.env,
    log,
  })
  // Resolve the effective backend once, here: the record keeps what actually
  // ran, not the flag that happened to be empty. That is what makes
  // `TEAMLEAD_AGENT` / `TEAMLEAD_AGENT_COMMAND` survive into a resume started
  // from a shell that no longer exports them.
  const startWorker = selectWorker({ explicit, env, preset: options.preset, log })
  const startIdentity = options.preset
    ? { backend: options.preset.name, agentCommand: null }
    : effectiveWorkerIdentity({
      backend: startWorker.backend,
      agentCommand: startWorker.agentCommand,
      env,
    })
  let agent = options.agent ?? buildAgent({ ...startIdentity, model: startWorker.model }, cwd)
  const store = createStore(stateDir, { warn: log })
  // A run belongs to a session id. Using the pid would make every new CLI
  // process a stranger and block `teamlead resume` from adopting a run left by
  // a crashed one, so the id is derived from the state directory instead.
  const parent = {
    id: `cli-${createHash('sha1').update(stateDir).digest('hex').slice(0, 8)}`,
    session: { header: { cwd } },
  }

  /**
   * What the run record keeps so a resume in a fresh process can rebuild this
   * backend. `envKeys` is names only: `--agent-env` values can be credentials,
   * and a run record is ordinary JSON on disk. A command line that looks like it
   * carries a key is not written at all; `agentCommandSecret` records why.
   */
  function workerRecord(identity) {
    const secret = identity.agentCommand ? looksLikeSecret(identity.agentCommand) : false
    return {
      backend: identity.backend ?? null,
      agentCommand: secret ? null : (identity.agentCommand ?? null),
      ...(secret ? { agentCommandSecret: true } : {}),
      model: startWorker.model ?? null,
      cwd: startWorker.cwd ?? cwd,
      ...(startWorker.envKeys.length > 0 ? { envKeys: startWorker.envKeys } : {}),
    }
  }

  const orchestrator = createOrchestrator({
    store,
    config,
    spawnChild: spec => agent.spawnChild(spec),
    readUsage: childId => agent.readUsage(childId),
    notify: run => log(`run ${run.id} ${run.status}`),
    cwd,
    answerChannel: 'standalone',
    log,
  })

  return {
    stateDir,
    get cwd() {
      return cwd
    },
    store,
    orchestrator,
    parent,
    async init() {
      await store.init()
      // Mark runs left active by a process that died as interrupted, so
      // `status` tells the truth and `resume` can adopt them.
      await orchestrator.recover()
      return this
    },
    /** Start a run and return its record immediately; work continues in the background. */
    async start(goal, extra = {}) {
      return orchestrator.start({
        goal,
        parent,
        parentSessionId: parent.id,
        cwd,
        ...extra,
        // Recorded last so a caller cannot replace it with something the
        // resume path would then trust blindly.
        worker: workerRecord(startIdentity),
      })
    },
    /**
     * Take over one interrupted run and keep going from its recorded plan.
     *
     * The backend is rebuilt from the run record unless this process was given
     * one explicitly: `teamlead run --agent-command ...` followed by a bare
     * `teamlead resume <id>` must not fall back to the default CLI.
     */
    async resume(runId) {
      const record = await store.read(runId)
      if (!record) {
        const quarantined = store.corrupt?.get?.(runId)
        if (quarantined) throw corruptStateError(runId, quarantined)
      }
      // A run that already finished only needs its answer read back; asking for
      // secrets or env values it will never use is noise.
      const finished = record?.status === 'completed'
      const worker = selectWorker({
        explicit,
        saved: record?.worker ?? null,
        env,
        preset: options.preset,
        runId,
        finished,
        log,
      })
      const identity = options.preset
        ? { backend: options.preset.name, agentCommand: null }
        : effectiveWorkerIdentity({
          backend: worker.backend,
          agentCommand: worker.agentCommand,
          env,
        })
      cwd = worker.cwd ?? requestedCwd
      if (!finished && !existsSync(cwd)) {
        const error = new Error(
          `运行记录里的工作目录 ${cwd} 已经不存在。用 teamlead resume ${runId} --cwd <目录> 指定这次的工作目录。`,
        )
        error.code = 'run-cwd-missing'
        throw error
      }
      // The orchestrator reads the boundary from the parent session, so the
      // recorded workspace — not the directory this resume was started in —
      // decides where isolation and merge targets live.
      parent.session.header.cwd = cwd
      if (!options.agent) agent = buildAgent({ ...identity, model: worker.model }, cwd)
      return orchestrator.resume(runId, parent)
    },
    /** Status with an optional wait, in seconds, until the run is terminal. */
    async status(runId, waitSeconds = 0) {
      return orchestrator.status(runId, waitSeconds)
    },
    async list() {
      return orchestrator.list()
    },
    async cancel(runId) {
      return orchestrator.cancel(runId)
    },
    /**
     * The merged report for a finished run, or null when it has not produced
     * one yet. An id that is not recorded is an error, not an empty report: the
     * CLI has to tell "no such run" apart from "no report so far".
     */
    async report(runId) {
      const record = await store.read(runId)
      if (!record) {
        const quarantined = store.corrupt?.get?.(runId)
        if (quarantined) throw corruptStateError(runId, quarantined)
        throw unknownRunError(runId)
      }
      return typeof record.report === 'string' && record.report.trim() ? record.report.trim() : null
    },
  }
}
