/**
 * The resume queue decides which interrupted turns run again, in what order, and
 * what it refuses to touch. Every refusal here protects user data: replaying a
 * finished turn, or replaying one with no assistant message to regenerate from,
 * is worse than leaving the session for the user to open.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { resumeInterruptedTurns } = await import("../src/lib/resume-interrupted.ts");

/** A store whose transcript and running set the test controls. */
function makeStore({ transcripts = {}, running = {}, onSelect = null, onRetry = null } = {}) {
  const calls = { select: [], retry: [] };
  const state = {
    activeSessionId: null,
    messages: [],
    runningSessions: running,
    async selectSession(id) {
      calls.select.push(id);
      if (onSelect) await onSelect(id, state);
      state.activeSessionId = id;
      state.messages = transcripts[id] ?? [];
    },
    async retryAssistantMessage(id) {
      calls.retry.push(id);
      if (onRetry) await onRetry(id, state);
    },
  };
  return { calls, state, getState: () => state };
}

/** A clock that only moves when something sleeps, so nothing waits for real. */
function virtualClock(onTick) {
  const clock = { t: 0 };
  return {
    clock,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
      onTick?.(clock.t);
      await Promise.resolve();
    },
  };
}

const TRANSCRIPT = [
  { id: "u1", role: "user" },
  { id: "a1", role: "assistant", turnId: "turn-a" },
];

test("a finished turn is re-dispatched and reported as resumed", async () => {
  const running = {};
  const store = makeStore({
    transcripts: { "session-a": TRANSCRIPT },
    running,
    // The retry makes the turn live, and one tick later it ends.
    onRetry: (_id, state) => {
      state.runningSessions["session-a"] = true;
    },
  });
  const { now, sleep } = virtualClock((t) => {
    if (t > 0) running["session-a"] = false;
  });

  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );

  assert.deepEqual(report.steps, [
    { sessionId: "session-a", turnId: "turn-a", outcome: "resumed" },
  ]);
  assert.deepEqual(store.calls.retry, ["a1"]);
});

test("turns are resumed one at a time, in order", async () => {
  const order = [];
  const running = {};
  const store = makeStore({
    transcripts: { "session-a": TRANSCRIPT, "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }] },
    running,
    onSelect: (id) => void order.push(`select:${id}`),
    onRetry: (_id, state) => {
      order.push(`retry:${state.activeSessionId}`);
      state.runningSessions[state.activeSessionId] = true;
    },
  });
  const { now, sleep } = virtualClock(() => {
    // Whatever is running ends after the first tick that sees it live.
    for (const id of Object.keys(running)) {
      if (running[id] && order.length > 1) running[id] = false;
    }
  });

  await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
    ],
    { store, now, sleep },
  );

  // Every action on session-a precedes any action on session-b.
  const firstB = order.findIndex((entry) => entry.includes("session-b"));
  assert.ok(order.slice(0, firstB).every((entry) => entry.includes("session-a")), order.join(", "));
});

test("a session with no assistant message is left alone", async () => {
  const store = makeStore({ transcripts: { "session-a": [{ id: "u1", role: "user" }] } });
  const { now, sleep } = virtualClock();
  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );
  assert.equal(report.steps[0].outcome, "no-assistant-message");
  assert.deepEqual(store.calls.retry, []);
});

test("a newer turn on the session means the snapshot is stale", async () => {
  const store = makeStore({
    transcripts: { "session-a": [{ id: "a9", role: "assistant", turnId: "turn-newer" }] },
  });
  const { now, sleep } = virtualClock();
  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );
  assert.equal(report.steps[0].outcome, "already-finished");
  assert.deepEqual(store.calls.retry, []);
});

test("a retry that starts nothing is reported instead of waiting forever", async () => {
  const store = makeStore({ transcripts: { "session-a": TRANSCRIPT } });
  const { now, sleep } = virtualClock();
  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep, startConfirmMs: 1_000 },
  );
  assert.equal(report.steps[0].outcome, "did-not-start");
});

test("a turn that runs past the wait moves on to the next candidate", async () => {
  const running = {};
  let phase = "a";
  const store = makeStore({
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
    },
    running,
    onRetry: (_id, state) => {
      const id = state.activeSessionId;
      phase = id === "session-b" ? "b" : "a";
      state.runningSessions[id] = true;
    },
  });
  // session-a's turn never ends; session-b's ends on the first tick.
  const { now, sleep } = virtualClock(() => {
    if (phase === "b") running["session-b"] = false;
  });

  const report = await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
    ],
    { store, now, sleep, turnWaitMs: 60_000 },
  );

  assert.equal(report.steps[0].outcome, "still-running");
  assert.equal(report.steps[1].outcome, "resumed");
});

test("a switch that does not take stops that candidate", async () => {
  const store = makeStore({ transcripts: { "session-a": TRANSCRIPT } });
  // The session was deleted between the snapshot and the resume.
  store.state.selectSession = async (id) => {
    store.calls.select.push(id);
    // activeSessionId stays null.
  };
  const { now, sleep } = virtualClock();
  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );
  assert.equal(report.steps[0].outcome, "switch-failed");
});

test("a throwing retry is a failed step, not a failed queue", async () => {
  const store = makeStore({
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
    },
    onRetry: (id) => {
      if (id === "a1") throw new Error("host is not ready");
    },
  });
  const running = {};
  const { now, sleep } = virtualClock((t) => {
    if (t > 0) running["session-b"] = false;
  });

  const report = await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
    ],
    { store, now, sleep, startConfirmMs: 500 },
  );

  assert.equal(report.steps[0].outcome, "failed");
  assert.equal(report.steps.length, 2, "the second candidate still ran");
});

test("shouldStop ends the queue without touching the next candidate", async () => {
  let stop = false;
  const store = makeStore({
    transcripts: { "session-a": TRANSCRIPT, "session-b": TRANSCRIPT },
  });
  const { now, sleep } = virtualClock();
  const report = await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-a" },
    ],
    {
      store,
      now,
      sleep,
      startConfirmMs: 100,
      onStep: () => {
        stop = true;
      },
      shouldStop: () => stop,
    },
  );
  assert.equal(report.steps.length, 1);
});

test("each settled candidate is reported once, in order", async () => {
  const seen = [];
  const running = {};
  const store = makeStore({
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
    },
    running,
    onRetry: (_id, state) => {
      state.runningSessions[state.activeSessionId] = true;
    },
  });
  const { now, sleep } = virtualClock((t) => {
    if (t > 0) for (const id of Object.keys(running)) running[id] = false;
  });

  await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
    ],
    { store, now, sleep, onStep: (step) => void seen.push(step.sessionId) },
  );

  assert.deepEqual(seen, ["session-a", "session-b"]);
});
