/**
 * The resume queue decides which interrupted turns run again, in what order, and
 * what it refuses to touch. Every refusal here protects user data: replaying a
 * finished turn, or replaying one with no assistant message to regenerate from,
 * is worse than leaving the session for the user to open.
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  resumeInterruptedTurns,
  startupResumeChoice,
  startedSessionIds,
} = await import("../src/lib/resume-interrupted.ts");

/** A store whose transcript and running set the test controls. */
function makeStore({
  transcripts = {},
  running = {},
  onSelect = null,
  onRetry = null,
  retry = null,
} = {}) {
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
      if (retry) {
        await retry(id, state);
        return;
      }
      if (onRetry) await onRetry(id, state);
    },
    setState(patch) {
      Object.assign(state, patch);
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

/** A per-session clock: polls every `sleepMs`, starting from `start`. */
function tickClock(onPoll) {
  const clock = { t: 0, polls: 0 };
  return {
    clock,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
      clock.polls += 1;
      onPoll?.(clock.polls, clock.t);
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
    // The retry makes the turn live; the queue only waits for it to report so.
    onRetry: (_id, state) => {
      state.runningSessions["session-a"] = true;
    },
  });
  const { now, sleep } = virtualClock();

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
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
    },
    running,
    onSelect: (id) => void order.push(`select:${id}`),
    onRetry: (_id, state) => {
      order.push(`retry:${state.activeSessionId}`);
      state.runningSessions[state.activeSessionId] = true;
    },
  });
  const { now, sleep } = virtualClock();

  await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
    ],
    { store, now, sleep },
  );

  // The second candidate is only submitted after the first reports running;
  // the queue never waits for the first turn to end.
  assert.deepEqual(order, [
    "select:session-a",
    "retry:session-a",
    "select:session-b",
    "retry:session-b",
  ]);
  assert.equal(running["session-a"], true, "a's long turn keeps running in the background");
  assert.equal(running["session-b"], true);
});

test("a turn still running in the background is reported as still-running, not re-dispatched", async () => {
  const running = { "session-a": true };
  const store = makeStore({
    transcripts: { "session-a": TRANSCRIPT },
    running,
  });
  const { now, sleep } = virtualClock();

  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );

  assert.deepEqual(report.steps, [
    { sessionId: "session-a", turnId: "turn-a", outcome: "still-running" },
  ]);
  // No second dispatch for a turn that is already on the wire.
  assert.deepEqual(store.calls.retry, []);
});

test("a replay with no assistant message is left to the user", async () => {
  const store = makeStore({
    transcripts: { "session-a": [{ id: "u1", role: "user" }] },
  });
  const { now, sleep } = virtualClock();

  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );

  assert.deepEqual(report.steps, [
    { sessionId: "session-a", turnId: "turn-a", outcome: "no-assistant-message" },
  ]);
  assert.deepEqual(store.calls.retry, []);
});

test("a turn that finished while the app was closed is not re-dispatched", async () => {
  // The snapshot named turn-a, but a newer reply now carries a different turn:
  // the turn finished between the last journal write and the crash.
  const store = makeStore({
    transcripts: {
      "session-a": [
        { id: "u1", role: "user" },
        { id: "a1", role: "assistant", turnId: "turn-b" },
      ],
    },
  });
  const { now, sleep } = virtualClock();

  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );

  assert.deepEqual(report.steps, [
    { sessionId: "session-a", turnId: "turn-a", outcome: "already-finished" },
  ]);
  assert.deepEqual(store.calls.retry, []);
});

test("a dispatch that never goes live is reported as did-not-start", async () => {
  const store = makeStore({ transcripts: { "session-a": TRANSCRIPT } });
  const { now, sleep } = virtualClock();

  const report = await resumeInterruptedTurns(
    [{ sessionId: "session-a", turnId: "turn-a" }],
    { store, now, sleep },
  );

  assert.deepEqual(report.steps, [
    { sessionId: "session-a", turnId: "turn-a", outcome: "did-not-start" },
  ]);
});

test("a failing store settles the candidate as failed and moves on", async () => {
  const seen = [];
  const store = makeStore({
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
    },
    onSelect: async (id) => {
      if (id === "session-a") throw new Error("boom");
    },
    onRetry: (_id, state) => {
      state.runningSessions[state.activeSessionId] = true;
    },
  });
  const { now, sleep } = virtualClock();

  const report = await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
    ],
    { store, now, sleep, onStep: (step) => void seen.push(step.sessionId) },
  );

  assert.deepEqual(report.steps.map((step) => step.outcome), ["failed", "resumed"]);
  assert.deepEqual(seen, ["session-a", "session-b"]);
});

test("a turn that does not report running is did-not-start, and the queue moves on", async () => {
  const running = {};
  const store = makeStore({
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
    },
    running,
    onRetry: (_id, state) => {
      // Only session-b ever reports its turn as running.
      if (state.activeSessionId === "session-b") {
        state.runningSessions[state.activeSessionId] = true;
      }
    },
  });
  const { now, sleep } = virtualClock();

  const report = await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
    ],
    { store, now, sleep },
  );

  assert.deepEqual(report.steps.map((step) => step.outcome), ["did-not-start", "resumed"]);
});

test("shouldStop stops the queue between candidates, mid-run", async () => {
  // session-a is still being confirmed (no running flag), session-b already
  // reports running. The app quits the moment b's turn is confirmed, before c
  // is ever switched to.
  const running = { "session-b": true };
  const store = makeStore({
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
    },
    running,
  });
  // The quit is observed from the step callback: after session-b settles,
  // before session-c is switched to.
  let stop = false;
  const { now, sleep } = virtualClock();
  const seen = [];
  let stepsDone = 0;
  const report = await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
      { sessionId: "session-c", turnId: "turn-c" },
    ],
    {
      store,
      now,
      sleep,
      shouldStop: () => stop,
      onStep: (step) => {
        seen.push(step.sessionId);
        stepsDone += 1;
        if (stepsDone === 2) stop = true;
      },
    },
  );

  // session-b was dispatched and left running; session-c was never touched.
  assert.deepEqual(seen, ["session-a", "session-b"]);
  assert.deepEqual(report.steps.map((step) => step.outcome), ["did-not-start", "still-running"]);
  assert.equal(running["session-b"], true);
  assert.equal(store.calls.select.includes("session-c"), false);
});

test("an unfinished offer runs automatically when the setting is on", () => {
  const offer = {
    takenAt: 1,
    clean: false,
    sessions: [{ sessionId: "session-a", turnId: "turn-a" }],
  };
  assert.equal(startupResumeChoice(offer, true), "auto");
  // The setting off only asks — it never drops work the user has not seen.
  assert.equal(startupResumeChoice(offer, false), "offer");
});

test("an empty or missing offer asks nothing", () => {
  assert.equal(startupResumeChoice(null, true), "none");
  assert.equal(startupResumeChoice(undefined, true), "none");
  assert.equal(startupResumeChoice({ takenAt: 1, clean: true, sessions: [] }, true), "none");
});

test("concurrent resumes: a running first turn does not block later candidates", async () => {
  // session-a's turn reports running on the second poll (after 400ms) and
  // stays live for the whole test; session-b and session-c must still be
  // submitted while it is on the wire.
  const running = { "session-a": false };
  const store = makeStore({
    transcripts: {
      "session-a": TRANSCRIPT,
      "session-b": [{ id: "a2", role: "assistant", turnId: "turn-b" }],
      "session-c": [{ id: "a3", role: "assistant", turnId: "turn-c" }],
    },
    running,
    onRetry: (_id, state) => {
      state.runningSessions[state.activeSessionId] = true;
    },
  });
  const { now, sleep } = virtualClock(() => {
    if (now() >= 400 && running["session-a"] === false) running["session-a"] = true;
  });

  const report = await resumeInterruptedTurns(
    [
      { sessionId: "session-a", turnId: "turn-a" },
      { sessionId: "session-b", turnId: "turn-b" },
      { sessionId: "session-c", turnId: "turn-c" },
    ],
    { store, now, sleep },
  );
  const outcomes = Object.fromEntries(report.steps.map((step) => [step.sessionId, step.outcome]));

  // Every candidate was submitted, and a's long-running turn never blocked them:
  // b and c were switched to and retried while a was still running.
  assert.deepEqual(store.calls.select, ["session-a", "session-b", "session-c"]);
  assert.equal(outcomes["session-a"], "resumed");
  assert.equal(outcomes["session-b"], "resumed");
  assert.equal(outcomes["session-c"], "resumed");
  assert.equal(running["session-a"], true, "a's turn kept running in the background");
  assert.deepEqual(startedSessionIds(report), ["session-a", "session-b", "session-c"]);
});

test("startedSessionIds only names the candidates that got on the wire", () => {
  const report = {
    steps: [
      { sessionId: "s1", turnId: "t1", outcome: "resumed" },
      { sessionId: "s2", turnId: "t2", outcome: "failed" },
      { sessionId: "s3", turnId: "t3", outcome: "did-not-start" },
      { sessionId: "s4", turnId: "t4", outcome: "no-assistant-message" },
    ],
  };
  assert.deepEqual(startedSessionIds(report), ["s1"]);
});
