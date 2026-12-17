/**
 * Terminate a spawned process *and its children*, then wait until it is gone.
 *
 * `child.kill()` only reaches the direct child. On Windows the grandchildren a
 * CLI spawns (here: the fake agent) keep running and keep their working
 * directory locked and their heartbeat fresh, so a later `resume` is refused as
 * "still owned" and `rm` fails with EBUSY. `taskkill /T /F` is the only portable
 * way to take the whole tree down there.
 */
import { spawnSync } from 'node:child_process'

/**
 * @param {import('node:child_process').ChildProcess} child - process to kill.
 * @param {object} [options]
 * @param {number} [options.timeoutMs] - how long to wait for the `exit` event.
 * @returns {Promise<void>} resolves once the process has exited.
 */
export function killTree(child, { timeoutMs = 15_000 } = {}) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()

  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      reject(new Error(`process ${child.pid} did not exit within ${timeoutMs}ms after the tree kill`))
    }, timeoutMs)
    function onExit() {
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', onExit)
  })

  if (process.platform === 'win32') {
    // Exit code 128 means "no such process": the child died between the check
    // above and here, which is what we wanted anyway.
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    if (result.error) child.kill('SIGKILL')
  } else {
    child.kill('SIGKILL')
  }

  return exited
}
