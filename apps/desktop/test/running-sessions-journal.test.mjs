/**
 * The journal is the only record of "what was running" that survives a killed
 * process. Everything here guards a way it could lie: resume work that already
 * finished (a clean quit), resume last week's work (an aged snapshot), or fail
 * to resume anything (a malformed read).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  RUNNING_SESSIONS_MAX_AGE_MS,
  clearRunningSessions,
  readRunningSessions,
  runningSessionsPath,
  writeRunningSessions,
} = await import("../electron/main/runtime/running-sessions-journal.ts");

function workspace() {
  return mkdtempSync(join(tmpdir(), "pi-resume-"));
}

const RUNNING = [
  { sessionId: "session-a", turnId: "turn-a" },
  { sessionId: "session-b", turnId: "turn-b" },
];

test("a written snapshot reads back with its sessions", () => {
  const dir = workspace();
  try {
    assert.equal(writeRunningSessions(dir, RUNNING, { now: 1_000, pid: 42 }), true);
    const snapshot = readRunningSessions(dir, { now: 2_000 });
    assert.ok(snapshot);
    assert.deepEqual(snapshot.sessions, RUNNING);
    assert.equal(snapshot.takenAt, 1_000);
    assert.equal(snapshot.pid, 42);
    assert.equal(snapshot.clean, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a clean quit still reports what it was running", () => {
  const dir = workspace();
  try {
    // Closing the window mid-turn is the ordinary unfinished case, so `clean`
    // records snapshot precision, not whether a resume should happen.
    writeRunningSessions(dir, RUNNING, { now: 1_000, clean: true });
    const snapshot = readRunningSessions(dir, { now: 2_000 });
    assert.deepEqual(snapshot?.sessions, RUNNING);
    assert.equal(snapshot?.clean, true);

    // …and a clean quit with nothing running is nothing to resume.
    writeRunningSessions(dir, [], { now: 1_000, clean: true });
    assert.equal(readRunningSessions(dir, { now: 2_000 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a snapshot older than the window is not resumed", () => {
  const dir = workspace();
  try {
    const takenAt = 1_000_000;
    writeRunningSessions(dir, RUNNING, { now: takenAt });
    assert.ok(readRunningSessions(dir, { now: takenAt + RUNNING_SESSIONS_MAX_AGE_MS - 1 }));
    assert.equal(readRunningSessions(dir, { now: takenAt + RUNNING_SESSIONS_MAX_AGE_MS + 1 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a timestamp from the future is rejected, so a clock jump resumes nothing", () => {
  const dir = workspace();
  try {
    writeRunningSessions(dir, RUNNING, { now: 5_000_000 });
    assert.equal(readRunningSessions(dir, { now: 1_000_000 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing journal, corrupt json and a wrong version all read as null", () => {
  const dir = workspace();
  try {
    assert.equal(readRunningSessions(dir), null);

    writeFileSync(runningSessionsPath(dir), "{not json", "utf8");
    assert.equal(readRunningSessions(dir), null);

    writeFileSync(
      runningSessionsPath(dir),
      JSON.stringify({ version: 2, takenAt: Date.now(), clean: false, sessions: RUNNING }),
      "utf8",
    );
    assert.equal(readRunningSessions(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty snapshot is not a resume", () => {
  const dir = workspace();
  try {
    writeRunningSessions(dir, [], { now: 1_000 });
    assert.equal(readRunningSessions(dir, { now: 2_000 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("entries without both ids are dropped, and a snapshot of only those is null", () => {
  const dir = workspace();
  try {
    writeRunningSessions(dir, RUNNING, { now: 1_000 });
    const raw = JSON.parse(
      JSON.stringify({
        version: 1,
        takenAt: 1_000,
        pid: 7,
        clean: false,
        sessions: [...RUNNING, { sessionId: "session-c" }, { sessionId: "", turnId: "t" }, null],
      }),
    );
    writeFileSync(runningSessionsPath(dir), JSON.stringify(raw), "utf8");
    const snapshot = readRunningSessions(dir, { now: 2_000 });
    assert.deepEqual(snapshot?.sessions, RUNNING);

    writeFileSync(
      runningSessionsPath(dir),
      JSON.stringify({ version: 1, takenAt: 1_000, pid: 7, clean: false, sessions: [{ sessionId: "x" }] }),
      "utf8",
    );
    assert.equal(readRunningSessions(dir, { now: 2_000 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writing creates the data directory when it does not exist yet", () => {
  const dir = workspace();
  try {
    const nested = join(dir, "data", "deeper");
    assert.equal(writeRunningSessions(nested, RUNNING, { now: 1_000 }), true);
    assert.equal(readRunningSessions(nested, { now: 2_000 })?.sessions.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearing removes the journal so it resumes once only", () => {
  const dir = workspace();
  try {
    writeRunningSessions(dir, RUNNING, { now: 1_000 });
    clearRunningSessions(dir);
    assert.equal(readRunningSessions(dir, { now: 2_000 }), null);
    // Clearing twice is not an error: the second start still clears its own.
    clearRunningSessions(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second write replaces the first instead of appending to it", () => {
  const dir = workspace();
  try {
    writeRunningSessions(dir, RUNNING, { now: 1_000 });
    writeRunningSessions(dir, [{ sessionId: "session-c", turnId: "turn-c" }], { now: 3_000 });
    const snapshot = readRunningSessions(dir, { now: 4_000 });
    assert.deepEqual(snapshot?.sessions, [{ sessionId: "session-c", turnId: "turn-c" }]);
    assert.equal(snapshot?.takenAt, 3_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
