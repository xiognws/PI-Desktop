// Start pi-autotest for a UI walkthrough and stop it again.
//
// Both walkthrough scripts (`autotest-ui-check.mjs`, `autotest-ui-shots.mjs`)
// spawn the engine with its own scratch data dir. Stopping it used to be a bare
// `service.kill()`: on Windows that ends only the direct child, leaves Node
// holding the child handle, and the log fd opened for its stdio was never
// closed — so a run that failed early could sit there with its summary already
// printed until someone killed it by hand. This stops the whole tree by pid,
// closes the log handle, and never throws out of cleanup.

import { spawn, execFileSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'

/** Stop the spawned service (whole process tree on Windows) and close the log fd. */
export function stopService(service, logFd) {
  const pid = service?.pid
  if (pid) {
    try {
      if (process.platform === 'win32') {
        // /T takes the children too; /F skips the graceful window that a
        // headless console child never gets anyway.
        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        service.kill('SIGKILL')
      }
    } catch {
      try {
        service.kill()
      } catch {
        // already gone
      }
    }
  }
  if (typeof logFd === 'number') {
    try {
      closeSync(logFd)
    } catch {
      // already closed
    }
  }
}

/**
 * Spawn the engine on `port` with `env`, writing its output to `logPath`.
 * Returns `{ service, logFd, stop }` — always pair it with `stop()` in a
 * `finally`.
 */
export function startService({ bin, port, cwd, env, logPath }) {
  const logFd = openSync(logPath, 'w')
  const service = spawn(bin, ['--host', '127.0.0.1', '--port', String(port)], {
    cwd,
    env,
    stdio: ['ignore', logFd, logFd],
  })
  return { service, logFd, stop: () => stopService(service, logFd) }
}
