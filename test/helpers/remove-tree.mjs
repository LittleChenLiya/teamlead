/**
 * Remove a throwaway directory tree, retrying the transient errors a filesystem
 * hands out while a git process or the OS is still closing a handle.
 *
 * A single `fsp.rm` is flaky on CI (EAGAIN/EBUSY/EPERM/ENOTEMPTY), and the
 * cleanup runs after the assertion, so a retry here is the difference between a
 * real failure and a red build with no information in it.
 */
import fsp from 'node:fs/promises'

const TRANSIENT = new Set(['EAGAIN', 'EBUSY', 'EPERM', 'ENOTEMPTY'])

/**
 * @param {string} target - directory or file to remove.
 * @param {object} [options]
 * @param {number} [options.attempts] - total tries before the error is rethrown.
 * @param {(target: string, options: object) => Promise<void>} [options.remove]
 *   - remover, injectable so a test can make the first call fail.
 * @param {(ms: number) => Promise<void>} [options.sleep] - backoff, injectable.
 * @returns {Promise<void>} resolves once the tree is gone.
 */
export async function removeTree(target, {
  attempts = 5,
  remove = (value, options) => fsp.rm(value, options),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await remove(target, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= attempts || !TRANSIENT.has(error?.code)) throw error
      await sleep(50 * attempt)
    }
  }
}
