import {
  clearRunningSessions,
  readRunningSessions,
  removeRunningSessions,
  runningSessionsSnapshotPath,
  snapshotRunningSessions,
  writeRunningSessions,
  type RunningSessionEntry,
  type RunningSessionsSnapshot,
} from "./running-sessions-journal.ts";

/**
 * How often the snapshot is refreshed. A crash can lose at most this much work
 * from the record; the quit path writes a final, exact one.
 *
 * Shorter than the health sampler on purpose: a minute of drift can hide a turn
 * that started after the last write, and a turn is exactly what a resume needs.
 */
export const RUNNING_SESSIONS_INTERVAL_MS = 15_000;

export type StartupResumeTracker = {
  /** Begin sampling; writes immediately, then on every interval. */
  start(): void;
  /** Final, exact snapshot at quit, marked clean. */
  stop(): void;
  /** What the previous process left unfinished, or null. */
  pending(): RunningSessionsSnapshot | null;
  /**
   * The renderer handled the offer. With session ids, only those are removed
   * from the journal so failed or untouched candidates retry next start;
   * without ids the whole journal is cleared (the legacy contract).
   */
  acknowledge(sessionIds?: ReadonlyArray<string>): void;
};

export function createStartupResumeTracker({
  dataDir,
  liveSessions,
  log,
  intervalMs = RUNNING_SESSIONS_INTERVAL_MS,
}: {
  dataDir: string;
  /** The turns that are live right now — `activeTurns` rendered as entries. */
  liveSessions: () => ReadonlyArray<RunningSessionEntry>;
  log?: (message: string, data?: Record<string, unknown>) => void;
  intervalMs?: number;
}): StartupResumeTracker {
  // Move the journal aside before the first write: the file belongs to the
  // previous process, and starting the interval first would overwrite it with
  // this one. The per-pid snapshot becomes the start's pending; the live
  // journal starts empty, so this process's own refreshes can never feed it
  // back to itself or to a later start.
  snapshotRunningSessions(dataDir, process.pid);
  const snapshotPath = runningSessionsSnapshotPath(dataDir, process.pid);
  let pending = readRunningSessions(dataDir, { path: snapshotPath });
  if (pending && pending.pid === process.pid) {
    // Two windows in one process (or a pid reused by the OS) would otherwise
    // resume work this process is already doing.
    pending = null;
  }
  if (pending) {
    log?.("startup-resume: previous run left unfinished turns", {
      sessions: pending.sessions.length,
      clean: pending.clean,
      ageMs: Date.now() - pending.takenAt,
    });
  }

  let timer: ReturnType<typeof setInterval> | null = null;

  const flush = (clean: boolean) => {
    const written = writeRunningSessions(dataDir, liveSessions(), { clean });
    if (!written) log?.("startup-resume: could not write the running-session snapshot");
  };

  return {
    start() {
      if (timer) return;
      flush(false);
      timer = setInterval(() => flush(false), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      // The last write is the exact one: `activeTurns` still holds the turns the
      // quit is about to interrupt, and `recordInterruptedTurns` will mark them.
      flush(true);
    },
    pending() {
      return pending;
    },
    acknowledge(sessionIds) {
      if (!pending) return;
      pending = null;
      if (sessionIds && sessionIds.length > 0) {
        removeRunningSessions(dataDir, new Set(sessionIds), { pid: process.pid, snapshotPath });
        return;
      }
      clearRunningSessions(dataDir, snapshotPath);
    },
  };
}
