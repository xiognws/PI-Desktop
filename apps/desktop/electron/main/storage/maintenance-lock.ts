/**
 * One process at a time may run queued storage maintenance.
 *
 * A storage move is queued from Settings and executed by the next launch: the
 * pointer file is rewritten and the whole data directory is copied or
 * relocated. Until now that could not race, because only one client could run
 * at all. Several clients now share a data directory, and two launches landing
 * in the window between "job queued" and "job done" would both move the same
 * data into the same target.
 *
 * The lock file sits beside the preferences file it protects, is claimed with
 * `wx` (the create itself decides the winner), and is treated as abandoned when
 * its owner is gone — the same rule the leader lock uses, because a crash in
 * the middle of a move must not lock a user out of their own data forever.
 */
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

import { isProcessAlive } from "../runtime/instance.ts";

/** Beside `storage-location.json`, inside the installation's `userData` anchor. */
export const STORAGE_MAINTENANCE_LOCK_FILE = "storage-maintenance.lock";

export type StorageMaintenanceLock = {
  path: string;
  pid: number;
};

type LockStamp = { pid: number; startedAt: string };

/** How often a contender retries after clearing an abandoned lock. */
const CLAIM_ATTEMPTS = 3;

export function storageMaintenanceLockPath(anchor: string): string {
  return join(anchor, STORAGE_MAINTENANCE_LOCK_FILE);
}

function readStamp(path: string): LockStamp | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Missing, or a writer caught between create and write: both read as "no
    // usable owner", and the caller decides with the file's age.
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const candidate = parsed as Partial<LockStamp>;
  if (
    typeof candidate.pid !== "number" ||
    !Number.isInteger(candidate.pid) ||
    candidate.pid <= 0
  ) {
    return null;
  }
  return {
    pid: candidate.pid,
    startedAt:
      typeof candidate.startedAt === "string" ? candidate.startedAt : "",
  };
}

export type StorageLockOptions = {
  pid?: number;
  /** Injectable liveness probe, so a test never has to spawn a process. */
  alive?: (pid: number) => boolean;
};

/**
 * Take the maintenance lock, or report that somebody else is running the job.
 *
 * `null` means another live process holds it, and the caller must not run the
 * queued job: running it twice is how a user loses data.
 */
export function acquireStorageMaintenanceLock(
  anchor: string,
  options: StorageLockOptions = {},
): StorageMaintenanceLock | null {
  const pid = options.pid ?? process.pid;
  const alive = options.alive ?? isProcessAlive;
  const path = storageMaintenanceLockPath(anchor);
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    try {
      const fd = openSync(path, "wx");
      writeSync(
        fd,
        JSON.stringify({ pid, startedAt: new Date().toISOString() }),
        null,
        "utf8",
      );
      closeSync(fd);
      return { path, pid };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stamp = readStamp(path);
      // No readable owner means a writer is between create and write, or the
      // file was truncated by a crash. Only a readable, live owner stops us.
      if (stamp && stamp.pid !== pid && alive(stamp.pid)) return null;
      if (stamp && stamp.pid === pid) return { path, pid };
      rmSync(path, { force: true });
    }
  }
  return null;
}

/** Release the lock, if this process still owns it. */
export function releaseStorageMaintenanceLock(
  lock: StorageMaintenanceLock | null,
): void {
  if (!lock) return;
  const stamp = readStamp(lock.path);
  if (stamp && stamp.pid !== lock.pid) return;
  rmSync(lock.path, { force: true });
}
