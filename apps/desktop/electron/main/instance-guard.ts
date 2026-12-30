/**
 * One live process per data directory.
 *
 * host-core keeps a single-writer SQLite database under the data directory, so
 * two app copies pointed at the same directory overwrite each other's writes.
 * The Electron single-instance lock only separates installations (`userData`),
 * and is skipped entirely when the caller names a data directory, so nothing
 * stopped a launch from joining a directory another copy already owns.
 *
 * `<dataRoot>/runtime/leader.lock` closes that gap. It is claimed with `wx`
 * (create-exclusive: the open itself is the test, so two instances starting
 * together cannot both believe they own the directory). On a collision the
 * lock is inspected: an owner whose pid is gone, or a file that is no longer a
 * readable lock past a short grace, has died and may be taken over — liveness
 * decides staleness, never age, because an owner that has been up for a week
 * is still the owner. A live owner's lock is never deleted.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Directory under the data root that holds process-owned runtime state. */
export const INSTANCE_RUNTIME_DIR = "runtime";

/** Name of the per-data-directory ownership lock. */
export const LEADER_LOCK_FILE = "leader.lock";

/**
 * How long an unreadable lock file may sit before another launch treats it as
 * abandoned. It covers a writer caught between `open` and `write`; a real
 * owner is readable immediately.
 */
export const UNREADABLE_LOCK_GRACE_MS = 30_000;

/** A contender re-checks once after clearing a stale lock, then gives way. */
const LOCK_CLAIM_ATTEMPTS = 2;

export type LeaderLock = {
  /** Process that owns the data directory. */
  pid: number;
  /** When that process started, so a recycled pid is not mistaken for it. */
  startedAt: string;
};

export type LeaderClaim =
  | { leader: true; path: string; lock: LeaderLock }
  | { leader: false; path: string; lock: LeaderLock | null };

export type LeaderClaimOptions = {
  /** Directory the lock guards — the data root, or the standalone data dir. */
  dataRoot: string;
  /** Defaults to this process. */
  pid?: number;
  /** ISO timestamp of this run's start; decides a recycled pid. */
  startedAt?: string;
  /** Injectable liveness probe, so a test never has to spawn a process. */
  alive?: (pid: number) => boolean;
  now?: () => number;
};

/** `<dataRoot>/runtime/leader.lock` — the ownership mark of a data directory. */
export function leaderLockPath(dataRoot: string): string {
  return join(dataRoot, INSTANCE_RUNTIME_DIR, LEADER_LOCK_FILE);
}

/** A lock body, or null when the content is not one of ours. */
export function parseLeaderLock(raw: string): LeaderLock | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const candidate = parsed as Partial<LeaderLock>;
  if (
    typeof candidate.pid !== "number" ||
    !Number.isInteger(candidate.pid) ||
    candidate.pid <= 0
  ) {
    return null;
  }
  if (typeof candidate.startedAt !== "string" || candidate.startedAt === "") {
    return null;
  }
  return { pid: candidate.pid, startedAt: candidate.startedAt };
}

/** The lock currently on disk, or null when there is none we can read. */
export function readLeaderLock(path: string): LeaderLock | null {
  try {
    return parseLeaderLock(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Whether `pid` names a live process.
 *
 * Signal 0 asks the OS without delivering anything: ESRCH means the process is
 * gone, EPERM means it exists and belongs to somebody else. Any other failure
 * is reported as "not alive", because the caller uses this to decide whether a
 * lock is stale, and a wrong "alive" would strand the data directory with no
 * leader at all.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Age of a file in milliseconds, or null when it cannot be stat-ed. */
function fileAgeMs(path: string, now: () => number): number | null {
  try {
    return Math.max(0, now() - statSync(path).mtimeMs);
  } catch {
    return null;
  }
}

/**
 * Why the current holder cannot own the data directory any more, or null when
 * it can.
 *
 * `own` distinguishes "the leader is me, from this run" (never stale while the
 * claim is held) from "the leader is a process that had my pid before the
 * machine recycled it".
 */
function staleReason(
  lock: LeaderLock | null,
  path: string,
  own: LeaderLock,
  options: { alive: (pid: number) => boolean; now: () => number },
): string | null {
  if (!lock) {
    // Gone between the failed create and the read: another contender released
    // it, so trying again is the right answer, not backing off.
    if (!existsSync(path)) return "lock vanished while claiming it";
    const age = fileAgeMs(path, options.now);
    // Unreadable and brand new: another instance is writing it right now.
    if (age === null) return null;
    return age >= UNREADABLE_LOCK_GRACE_MS ? "unreadable lock left behind" : null;
  }
  if (lock.pid === own.pid && lock.startedAt === own.startedAt) return null;
  if (lock.pid === own.pid) return "lock carried this pid from an earlier run";
  return options.alive(lock.pid) ? null : "leader process is gone";
}

function writeLeaderLock(path: string, lock: LeaderLock): void {
  // `wx` is O_CREAT|O_EXCL: the winner is decided by the create, so two
  // instances starting together cannot both believe they own the lock.
  const fd = openSync(path, "wx");
  try {
    writeSync(fd, `${JSON.stringify(lock)}\n`, null, "utf8");
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
}

/**
 * Claim the data directory, or find out who holds it.
 *
 * Sync and side-effect-explicit on purpose: the boot sequence asks once, at
 * installation time and before host-core is spawned for the data directory,
 * and a caller that cannot write into the data root fails loudly rather than
 * silently claiming nothing.
 */
export function acquireLeaderLock(options: LeaderClaimOptions): LeaderClaim {
  const pid = options.pid ?? process.pid;
  const path = leaderLockPath(options.dataRoot);
  const own: LeaderLock = {
    pid,
    startedAt: options.startedAt ?? new Date().toISOString(),
  };
  const alive = options.alive ?? isProcessAlive;
  const now = options.now ?? (() => Date.now());
  mkdirSync(dirname(path), { recursive: true });

  for (let attempt = 0; attempt < LOCK_CLAIM_ATTEMPTS; attempt += 1) {
    try {
      writeLeaderLock(path, own);
      return { leader: true, path, lock: own };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const current = readLeaderLock(path);
    if (!staleReason(current, path, own, { alive, now })) {
      return { leader: false, path, lock: current };
    }
    // The claim was abandoned. Deleting it is a race by construction — two
    // contenders can both see the same stale file — so the next loop iteration
    // re-creates it with `wx` and exactly one of them wins.
    rmSync(path, { force: true });
  }

  // Lost the re-create race: whoever re-created the lock keeps the directory.
  return { leader: false, path, lock: readLeaderLock(path) };
}
