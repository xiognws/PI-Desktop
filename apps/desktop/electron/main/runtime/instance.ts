/**
 * What belongs to one client instance rather than to the installation.
 *
 * Several clients may run on the same machine against the same data
 * directory: they share the database, the sessions and the projects, which is
 * the point of the feature, but they must not share the artefacts of a running
 * process. Two processes writing one `runtime.json`, one run marker or one log
 * file overwrite each other, and a file that names a port from the instance
 * that has already exited points a reader at a dead listener.
 *
 * So every process-owned file lives under `<dataDir>/runtime/<pid>/`, and the
 * one thing the whole installation does need to agree on — who owns the
 * machine-wide resources — lives beside those directories as `leader.lock`.
 *
 * ## Leadership
 *
 * The tray, the process-wide shortcuts, the scheduled-task poll and the update
 * check exist once per machine, not once per window: two tray icons for one app
 * and two pollers dispatching the same due task is exactly the failure this
 * prevents. The first instance to claim `leader.lock` owns them; the rest are
 * ordinary windows.
 *
 * The lock is a file the kernel releases nothing of, so it is claimed with
 * `wx` (create-exclusive: the open itself is the test) and inspected on
 * collision: an owner whose pid is gone, or a lock with no readable owner past
 * a short grace, has died and may be taken over. Staleness is decided by
 * liveness rather than by age, because a leader that has been up for a week is
 * still the leader.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Directory under the data root that holds per-instance runtime state. */
export const INSTANCE_RUNTIME_DIR = "runtime";

/** Name of the installation-wide leadership lock. */
export const LEADER_LOCK_FILE = "leader.lock";

/**
 * How long an unreadable lock file may sit before another instance treats it
 * as abandoned. It covers a writer caught between `open` and `write`; a real
 * owner is readable immediately.
 */
export const UNREADABLE_LOCK_GRACE_MS = 30_000;

/** How often a contender retries after clearing someone else's stale lock. */
const LEADER_CLAIM_ATTEMPTS = 3;

export type LeaderLock = {
  /** Process that claims the installation-wide resources. */
  pid: number;
  /** When that process started, so a recycled pid is not mistaken for it. */
  startedAt: string;
};

export type LeaderElection =
  | { leader: true; path: string; lock: LeaderLock }
  | { leader: false; path: string; lock: LeaderLock | null };

/**
 * Whether this launch must give way to an instance that already runs.
 *
 * It must not. An installation is one data directory, and the product runs
 * several clients over it at once — each with its own window, its own
 * processes and its own runtime slice — while a single leader owns what can
 * only exist once per machine (see the module comment above). Electron's lock
 * cannot express that: it is all-or-nothing per `userData`, so keeping it
 * meant the second double-click disappeared instead of opening a window.
 */
export function instanceLaunchPolicy(): { singleInstanceLock: boolean } {
  return { singleInstanceLock: false };
}

/** `<dataDir>/runtime/<pid>` — this process's slice of the shared runtime state. */
export function instanceRuntimeDir(
  dataDir: string,
  pid: number = process.pid,
): string {
  return join(dataDir, INSTANCE_RUNTIME_DIR, String(pid));
}

/** `<dataDir>/runtime/<pid>`, created if missing. */
export function ensureInstanceRuntimeDir(
  dataDir: string,
  pid: number = process.pid,
): string {
  const dir = instanceRuntimeDir(dataDir, pid);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** `<dataDir>/runtime/leader.lock`. */
export function leaderLockPath(dataDir: string): string {
  return join(dataDir, INSTANCE_RUNTIME_DIR, LEADER_LOCK_FILE);
}

/** A lock body, or null when the file is missing or not one of ours. */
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
 * Delete the runtime slices left behind by instances that are gone.
 *
 * A crash leaves `<dataDir>/runtime/<pid>/autotest/runtime.json` naming a port
 * nothing listens on, and a reader that falls back to "the newest descriptor"
 * would then connect to a dead engine. The directory of a process that still
 * runs is never touched — pid liveness is the same rule the leader lock uses —
 * so a recycled pid can only cost a stale directory, never a live one.
 *
 * Returns the pids whose directories were removed.
 */
export function pruneInstanceRuntimeDirs(
  dataDir: string,
  options: { alive?: (pid: number) => boolean; selfPid?: number } = {},
): number[] {
  const root = join(dataDir, INSTANCE_RUNTIME_DIR);
  const self = options.selfPid ?? process.pid;
  const alive = options.alive ?? isProcessAlive;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    // No runtime tree yet: nothing has run against this data directory.
    return [];
  }
  const removed: number[] = [];
  for (const entry of entries) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0 || pid === self) continue;
    if (alive(pid)) continue;
    try {
      rmSync(join(root, entry), { recursive: true, force: true });
      removed.push(pid);
    } catch {
      // A file another process still holds open is not worth failing a boot
      // over; the next launch tries again.
      continue;
    }
  }
  return removed;
}

/**
 * Whether `pid` names a live process.
 *
 * Signal 0 asks the OS without delivering anything: ESRCH means the process is
 * gone, EPERM means it exists and belongs to somebody else. Any other failure
 * is reported as "not alive", because the caller uses this to decide whether a
 * lock is stale and a wrong "alive" would strand the installation with no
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
 * Why the current holder cannot be the leader any more, or null when it can.
 *
 * `ownPid` distinguishes "the leader is me, from this run" (never stale while
 * the claim is held) from "the leader is a process that had my pid before the
 * machine recycled it".
 */
function staleReason(
  lock: LeaderLock | null,
  path: string,
  own: { pid: number; startedAt: string },
  options: { alive: (pid: number) => boolean; now: () => number },
): string | null {
  if (!lock) {
    // Gone between the failed create and the read: another contender released
    // it, so trying again is the right answer, not becoming a follower.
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

export type LeaderElectionOptions = {
  dataDir: string;
  /** Defaults to this process. */
  pid?: number;
  /** ISO timestamp of this run's start; decides a recycled pid. */
  startedAt: string;
  /** Injectable liveness probe, so a test never has to spawn a process. */
  alive?: (pid: number) => boolean;
  now?: () => number;
};

/**
 * Claim leadership of `dataDir`, or find out who holds it.
 *
 * Sync and side-effect-explicit on purpose: the boot sequence asks once, before
 * it creates a tray or registers an accelerator, and a caller that cannot write
 * into the data directory must fail loudly rather than silently claim nothing.
 */
export function electLeaderInstance(options: LeaderElectionOptions): LeaderElection {
  const pid = options.pid ?? process.pid;
  const path = leaderLockPath(options.dataDir);
  const own: LeaderLock = { pid, startedAt: options.startedAt };
  const alive = options.alive ?? isProcessAlive;
  const now = options.now ?? (() => Date.now());
  mkdirSync(dirname(path), { recursive: true });

  for (let attempt = 0; attempt < LEADER_CLAIM_ATTEMPTS; attempt += 1) {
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

  return { leader: false, path, lock: readLeaderLock(path) };
}

/**
 * Give up leadership, if this process still holds it.
 *
 * Called on the committed quit path, so the next launch does not have to wait
 * for a liveness probe to discover that the leader is gone. A lock that names
 * another process is left alone: it is not this instance's to release.
 */
export function releaseLeaderInstance(options: {
  dataDir: string;
  pid?: number;
}): boolean {
  const pid = options.pid ?? process.pid;
  const path = leaderLockPath(options.dataDir);
  if (readLeaderLock(path)?.pid !== pid) return false;
  rmSync(path, { force: true });
  return true;
}
