/**
 * Remove the workspace directories a test file's runs left in this checkout.
 *
 * These unit tests build the orchestrator without a `cwd`, so it falls back to
 * `process.cwd()` — the checkout itself — and workspace isolation creates real
 * worktrees under `<repo>/.superagent/worktrees/<runId>/wN`. `release` deletes
 * the per-worker checkout but keeps the run's parent directory, so every run
 * left an empty directory in the repository.
 *
 * Deleting the whole pool when a file finishes would race with the other file
 * in the same parallel batch, so only the run ids that file started are removed.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { removeTree } from './remove-tree.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Record every run id `orchestrator.start` returns, so cleanup knows exactly
 * what this file created. A run another file started has a different id.
 *
 * @param {object} orchestrator - value returned by `createOrchestrator`.
 * @param {string[]} runIds - array the ids are appended to.
 * @returns {object} the same orchestrator.
 */
export function trackRunWorkspaces(orchestrator, runIds) {
  const start = orchestrator.start.bind(orchestrator)
  orchestrator.start = async (...args) => {
    const run = await start(...args)
    if (run?.id) runIds.push(String(run.id))
    return run
  }
  return orchestrator
}

/**
 * Delete the workspace directory of each recorded run, if one exists.
 *
 * @param {string[]} runIds - ids collected by `trackRunWorkspaces`.
 * @returns {Promise<void>} resolves once every directory is gone.
 */
export async function cleanRunWorkspaces(runIds) {
  await Promise.all(runIds.map(runId => removeTree(
    path.join(REPO, '.superagent', 'worktrees', runId),
  ).catch(() => {})))
}
