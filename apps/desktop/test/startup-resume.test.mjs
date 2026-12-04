/**
 * The tracker is the seam between "a process died mid-turn" and "the next start
 * knows about it". Its orderings are the point: read before the first write, and
 * never hand this process its own snapshot back.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { createStartupResumeTracker } = await import("../electron/main/runtime/startup-resume.ts");
const { readRunningSessions, writeRunningSessions } = await import(
  "../electron/main/runtime/running-sessions-journal.ts"
);

function workspace() {
  return mkdtempSync(join(tmpdir(), "pi-startup-resume-"));
}

const LEFT_BEHIND = [{ sessionId: "session-a", turnId: "turn-a" }];

test("a snapshot left by the previous process becomes pending", () => {
  const dir = workspace();
  try {
    // pid 1 is not this process: that is what "the previous run" looks like.
    writeRunningSessions(dir, LEFT_BEHIND, { now: Date.now(), pid: 1 });
    const tracker = createStartupResumeTracker({ dataDir: dir, liveSessions: () => [] });
    assert.deepEqual(tracker.pending()?.sessions, LEFT_BEHIND);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("this process's own snapshot is never handed back", () => {
  const dir = workspace();
  try {
    writeRunningSessions(dir, LEFT_BEHIND, { now: Date.now(), pid: process.pid });
    const tracker = createStartupResumeTracker({ dataDir: dir, liveSessions: () => [] });
    assert.equal(tracker.pending(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("starting writes the live turns before any interval elapses", () => {
  const dir = workspace();
  try {
    let live = LEFT_BEHIND;
    const tracker = createStartupResumeTracker({
      dataDir: dir,
      liveSessions: () => live,
      intervalMs: 60_000,
    });
    tracker.start();
    assert.deepEqual(readRunningSessions(dir)?.sessions, LEFT_BEHIND);

    live = [{ sessionId: "session-b", turnId: "turn-b" }];
    tracker.stop();
    assert.deepEqual(readRunningSessions(dir)?.sessions, [{ sessionId: "session-b", turnId: "turn-b" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the interval keeps the snapshot current, and stop ends it", async () => {
  const dir = workspace();
  try {
    const live = [{ sessionId: "session-a", turnId: "turn-a" }];
    const tracker = createStartupResumeTracker({
      dataDir: dir,
      liveSessions: () => live,
      intervalMs: 20,
    });
    tracker.start();
    live.push({ sessionId: "session-b", turnId: "turn-b" });
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && (readRunningSessions(dir)?.sessions.length ?? 0) < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(readRunningSessions(dir)?.sessions.length, 2);

    tracker.stop();
    live.push({ sessionId: "session-c", turnId: "turn-c" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Stop cleared the interval, so the third turn never reaches the journal.
    assert.equal(readRunningSessions(dir)?.sessions.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop marks the snapshot clean and keeps the sessions it interrupted", () => {
  const dir = workspace();
  try {
    const tracker = createStartupResumeTracker({ dataDir: dir, liveSessions: () => LEFT_BEHIND });
    tracker.start();
    tracker.stop();
    const snapshot = readRunningSessions(dir);
    assert.equal(snapshot?.clean, true);
    assert.deepEqual(snapshot?.sessions, LEFT_BEHIND);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acknowledging drops the journal so a resume happens once", () => {
  const dir = workspace();
  try {
    writeRunningSessions(dir, LEFT_BEHIND, { now: Date.now(), pid: 1 });
    const tracker = createStartupResumeTracker({ dataDir: dir, liveSessions: () => [] });
    assert.ok(tracker.pending());
    tracker.acknowledge();
    assert.equal(tracker.pending(), null);
    assert.equal(readRunningSessions(dir), null);

    // A fresh start after an acknowledged one has nothing to resume.
    const next = createStartupResumeTracker({ dataDir: dir, liveSessions: () => [] });
    assert.equal(next.pending(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("starting the same tracker twice does not stack intervals", async () => {
  const dir = workspace();
  try {
    let calls = 0;
    const tracker = createStartupResumeTracker({
      dataDir: dir,
      liveSessions: () => {
        calls += 1;
        return LEFT_BEHIND;
      },
      intervalMs: 20,
    });
    tracker.start();
    tracker.start();
    tracker.start();
    await new Promise((resolve) => setTimeout(resolve, 70));
    tracker.stop();
    // One initial write plus roughly three ticks; three timers would be ~4x.
    assert.ok(calls <= 6, `liveSessions was read ${calls} times`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
