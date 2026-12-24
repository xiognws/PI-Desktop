import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * What was running the last time this process stopped.
 *
 * A clean quit already writes a `pause` entry for every interrupted turn, but
 * that hook only runs when the quit reaches it: a crash, a killed process or a
 * forced restart never does. This journal is the other half — a small snapshot
 * rewritten while the app runs, so the next start can answer "what was in
 * flight" no matter how the previous process ended.
 *
 * The snapshot is deliberately not a database query. `turns.status` cannot tell
 * a quit-interrupted turn from one the user stopped by hand, so scanning it
 * would resume dozens of history sessions; `activeTurns` in main is the only
 * place that knows what was actually live.
 */
export type RunningSessionEntry = { sessionId: string; turnId: string };

export type RunningSessionsSnapshot = {
  version: 1;
  /** Wall clock of the snapshot, in milliseconds. */
  takenAt: number;
  /** Process that wrote it. */
  pid: number;
  /** True only when the writer got to close the journal itself. */
  clean: boolean;
  sessions: RunningSessionEntry[];
};

export const RUNNING_SESSIONS_FILE = "running-sessions.json";

/**
 * A snapshot older than this describes a different day, not "what was running
 * when you closed it". Resuming it would restart work the user has long moved
 * past, so age alone discards it.
 */
export const RUNNING_SESSIONS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function runningSessionsPath(dataDir: string): string {
  return join(dataDir, RUNNING_SESSIONS_FILE);
}

/**
 * A per-process copy of the journal taken at start and kept until this pid
 * exits, so this process never hands its own entries back to the next start.
 * Distinct from `runningSessionsPath`: that file is the shared journal; this
 * one is a private receipt for `removeRunningSessions` to delete.
 */
export function runningSessionsSnapshotPath(dataDir: string, pid: number): string {
  return join(dataDir, `running-sessions-${pid}.snapshot.json`);
}

/**
 * Write beside the target and rename over it: a crash mid-write leaves the
 * previous snapshot intact instead of half a file that reads as corrupt.
 *
 * Never throws. Losing a snapshot costs one resume; it must not cost a session.
 */
export function writeRunningSessions(
  dataDir: string,
  sessions: ReadonlyArray<RunningSessionEntry>,
  options: { clean?: boolean; now?: number; pid?: number; path?: string } = {},
): boolean {
  const target = options.path ?? runningSessionsPath(dataDir);
  const snapshot: RunningSessionsSnapshot = {
    version: 1,
    takenAt: options.now ?? Date.now(),
    pid: options.pid ?? process.pid,
    clean: options.clean ?? false,
    sessions: sessions.map((entry) => ({ sessionId: entry.sessionId, turnId: entry.turnId })),
  };
  const temp = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temp, JSON.stringify(snapshot), "utf8");
    renameSync(temp, target);
    return true;
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // The stale temp is harmless: the next write replaces it.
    }
    return false;
  }
}

function isEntry(value: unknown): value is RunningSessionEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.sessionId === "string" &&
    entry.sessionId.length > 0 &&
    typeof entry.turnId === "string" &&
    entry.turnId.length > 0
  );
}

/**
 * Read the previous process's snapshot, or `null` when there is nothing worth
 * resuming. Every rejection reason is silent by design: a missing, malformed,
 * foreign-version, aged-out or empty journal all mean "start normally".
 *
 * A clean quit is *not* a rejection reason. Closing the window while a turn runs
 * is the most common way to leave work unfinished, and the quit hook marks those
 * turns `interrupted` precisely so a later start can find them. `clean` only
 * records how precise the snapshot is — written at quit instead of up to one
 * interval earlier — so a resume can log which kind it is working from.
 *
 * With `pid`, a journal written by that same pid reads back as null: it is
 * this process's own record, not the previous run's.
 */
export function readRunningSessions(
  dataDir: string,
  options: { now?: number; maxAgeMs?: number; pid?: number; path?: string } = {},
): RunningSessionsSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(options.path ?? runningSessionsPath(dataDir), "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const raw = parsed as Record<string, unknown>;
  if (raw.version !== 1) return null;
  if (typeof raw.takenAt !== "number" || !Number.isFinite(raw.takenAt)) return null;

  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? RUNNING_SESSIONS_MAX_AGE_MS;
  // A clock that jumped backwards must not disable the feature, and one that
  // jumped forwards beyond the window means the snapshot is stale either way.
  if (raw.takenAt > now + 60_000) return null;
  if (now - raw.takenAt > maxAge) return null;

  if (!Array.isArray(raw.sessions)) return null;
  const sessions = raw.sessions.filter(isEntry);
  if (sessions.length === 0) return null;

  const snapshot: RunningSessionsSnapshot = {
    version: 1,
    takenAt: raw.takenAt,
    pid: typeof raw.pid === "number" ? raw.pid : 0,
    clean: raw.clean === true,
    sessions,
  };
  if (options.pid !== undefined && snapshot.pid === options.pid) return null;
  return snapshot;
}

/** Move the journal aside under a per-process name, taking ownership of it:
 * the start's pending offer now lives in the snapshot, and the live journal
 * starts empty so this process's own refreshes can never feed it back to
 * itself or to a later start.
 */
export function snapshotRunningSessions(dataDir: string, pid: number): void {
  try {
    renameSync(runningSessionsPath(dataDir), runningSessionsSnapshotPath(dataDir, pid));
  } catch {
    // No journal to take: the start has nothing to offer.
  }
}

/** Remove the journal once a start has consumed it, so it resumes once only. */
/** Remove the start's snapshot once it has been consumed, so it resumes once
 * only. The live journal is left alone: it belongs to the running process and
 * is re-read as the *next* start's pending.
 */
export function clearRunningSessions(dataDir: string, snapshotPath?: string): void {
  try {
    rmSync(snapshotPath ?? runningSessionsPath(dataDir), { force: true });
  } catch {
    // A leftover file is read again next start and ignored by age.
  }
}

/**
 * Remove only the named sessions from the start's snapshot, leaving the rest
 * for the next start to retry. The snapshot's age is refreshed so a partial
 * acknowledgement is not mistaken for an old leftover.
 *
 * Writing an empty session list removes the snapshot instead of leaving one
 * that reads back as null; the net effect is "all acknowledged".
 * Never throws: a leftover file is re-read next start and ignored by age.
 */
export function removeRunningSessions(
  dataDir: string,
  sessionIds: ReadonlySet<string>,
  options: { now?: number; pid?: number; snapshotPath?: string } = {},
): void {
  const snapshot = readRunningSessions(dataDir, {
    now: options.now,
    path: options.snapshotPath,
  });
  if (!snapshot) return;
  const remaining = snapshot.sessions.filter(
    (entry) => !sessionIds.has(entry.sessionId),
  );
  try {
    if (remaining.length === 0) {
      clearRunningSessions(dataDir, options.snapshotPath);
      return;
    }
    if (!writeRunningSessions(dataDir, remaining, {
      clean: snapshot.clean,
      now: options.now,
      pid: options.pid,
      path: options.snapshotPath,
    })) {
      throw new Error("journal write failed");
    }
  } catch {
    // A leftover file is read again next start and ignored by age.
  }
}
