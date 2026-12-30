import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLeaderLock,
  isProcessAlive,
  leaderLockPath,
  parseLeaderLock,
  readLeaderLock,
  UNREADABLE_LOCK_GRACE_MS,
} from "../electron/main/instance-guard.ts";

function withTempRoot(run) {
  const root = mkdtempSync(join(tmpdir(), "pi-instance-guard-"));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const T0 = "2024-05-01T08:00:00.000Z";
const T1 = "2024-05-01T08:00:01.000Z";

describe("instance guard", () => {
  it("a fresh data directory claims the lock and records the owning pid", () => {
    withTempRoot((root) => {
      const claim = acquireLeaderLock({
        dataRoot: root,
        pid: 41001,
        startedAt: T0,
      });

      assert.equal(claim.leader, true);
      assert.equal(claim.path, leaderLockPath(root));
      assert.equal(claim.lock.pid, 41001);
      assert.ok(existsSync(leaderLockPath(root)));
      assert.deepEqual(readLeaderLock(leaderLockPath(root)), {
        pid: 41001,
        startedAt: T0,
      });
    });
  });

  it("a second launch gives way while the recorded owner is alive and leaves the lock untouched", () => {
    withTempRoot((root) => {
      const first = acquireLeaderLock({
        dataRoot: root,
        pid: 41001,
        startedAt: T0,
      });
      assert.equal(first.leader, true);

      const before = readFileSync(leaderLockPath(root), "utf8");
      const alive = () => true;
      const second = acquireLeaderLock({
        dataRoot: root,
        pid: 41002,
        startedAt: T1,
        alive,
      });

      assert.equal(second.leader, false);
      assert.equal(second.lock.pid, 41001);
      // The live owner's lock is never deleted or rewritten by the loser.
      assert.equal(readFileSync(leaderLockPath(root), "utf8"), before);
    });
  });

  it("a lock whose owner is gone is taken over", () => {
    withTempRoot((root) => {
      const first = acquireLeaderLock({
        dataRoot: root,
        pid: 41001,
        startedAt: T0,
      });
      assert.equal(first.leader, true);

      const deadOwner = () => false;
      const next = acquireLeaderLock({
        dataRoot: root,
        pid: 41002,
        startedAt: T1,
        alive: deadOwner,
      });

      assert.equal(next.leader, true);
      assert.deepEqual(readLeaderLock(leaderLockPath(root)), {
        pid: 41002,
        startedAt: T1,
      });
    });
  });

  it("an unreadable lock past the grace window is taken over even when a probe would call the pid alive", () => {
    withTempRoot((root) => {
      const lockPath = leaderLockPath(root);
      mkdirSync(join(root, "runtime"), { recursive: true });
      writeFileSync(lockPath, "{ this is not a lock", "utf8");
      const lateEnough = () => Date.now() + UNREADABLE_LOCK_GRACE_MS + 5_000;

      const claim = acquireLeaderLock({
        dataRoot: root,
        pid: 41002,
        startedAt: T1,
        alive: () => true,
        now: lateEnough,
      });

      assert.equal(claim.leader, true);
      assert.deepEqual(readLeaderLock(lockPath), {
        pid: 41002,
        startedAt: T1,
      });
    });
  });

  it("an unreadable lock younger than the grace window is not taken over", () => {
    withTempRoot((root) => {
      const lockPath = leaderLockPath(root);
      mkdirSync(join(root, "runtime"), { recursive: true });
      const garbage = "{ a writer may still be mid-write";
      writeFileSync(lockPath, garbage, "utf8");

      const claim = acquireLeaderLock({
        dataRoot: root,
        pid: 41002,
        startedAt: T1,
        alive: () => true,
      });

      assert.equal(claim.leader, false);
      assert.equal(claim.lock, null);
      assert.equal(readFileSync(lockPath, "utf8"), garbage);
    });
  });

  it("a lock carrying this pid from an earlier run is taken over", () => {
    withTempRoot((root) => {
      const lockPath = leaderLockPath(root);
      mkdirSync(join(root, "runtime"), { recursive: true });
      writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: process.pid, startedAt: "1999-01-01T00:00:00.000Z" })}\n`,
        "utf8",
      );

      const claim = acquireLeaderLock({
        dataRoot: root,
        pid: process.pid,
        startedAt: T0,
        alive: () => true,
      });

      assert.equal(claim.leader, true);
      assert.deepEqual(readLeaderLock(lockPath), {
        pid: process.pid,
        startedAt: T0,
      });
    });
  });

  it("a lock body without a usable pid is not an owner", () => {
    assert.equal(parseLeaderLock('{"pid": 0, "startedAt": "x"}'), null);
    assert.equal(parseLeaderLock('{"pid": "41001", "startedAt": "x"}'), null);
    assert.equal(parseLeaderLock('{"pid": 41001}'), null);
    assert.equal(parseLeaderLock("not json"), null);
    assert.equal(parseLeaderLock(""), null);
  });

  it("the liveness probe accepts this process and rejects an invalid pid", () => {
    assert.equal(isProcessAlive(process.pid), true);
    assert.equal(isProcessAlive(0), false);
    assert.equal(isProcessAlive(-1), false);
  });
});
