/**
 * Host truth for "which sessions have a turn running".
 *
 * The renderer's own `runningSessions` map is filled by the events this window
 * happens to receive, which is right for a turn it watched start and wrong for
 * everything else: a turn that finished while another window had focus, a kernel
 * disposed under this renderer, a turn already running when the window opened.
 * Those all left a dot spinning or missing. The host drives the turns, so its
 * list is the only source that covers them, and it replaces the flag wholesale —
 * a session it does not name is not running.
 */
export function adoptHostRunningSessions(
  runningSessionIds: readonly string[],
): Record<string, true> {
  const running: Record<string, true> = {};
  for (const id of runningSessionIds) {
    if (id) running[id] = true;
  }
  return running;
}
