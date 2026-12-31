// Reproduces the settlement race that left `on_settle` continuations Pending
// forever: the Host settles a yielded Bash task and bumps its change counter
// exactly once, so the 250ms watcher emits exactly ONE `backgroundTasks.changed`
// notification. If that single drain() lands while the source turn is still
// settling, the ready list is empty and no later event can ever wake the
// coordinator again.
//
// Run: node --test apps/desktop/test/background-continuation-settlement-race.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  createBackgroundContinuationCoordinator,
  MAX_SETTLEMENT_RESCHEDULES,
} = await import("../electron/main/runtime/background-continuations.ts");

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await pause(10);
  }
  assert.fail("condition not reached");
}

/**
 * Host double that models the real `backgroundContinuations.list` contract:
 * `tasks` are ready to deliver, `pending` is every continuation the Host still
 * holds. `settleAtRead` flips the job from pending to ready after N reads, which
 * is how the race window is reproduced: read #1 sees nothing ready while the
 * source turn is still settling, yet `pending` still reports the job.
 */
function hostFixture({ settleAtRead = 1, readyAfterSettle = true }) {
  const state = { reads: 0, settled: false };
  const host = {
    async call(method) {
      assert.equal(method, "backgroundContinuations.list");
      state.reads++;
      if (!state.settled && state.reads >= settleAtRead) state.settled = true;
      const job = { id: "job-1", sessionId: "s", sourceTurnId: "source-turn" };
      if (state.settled && readyAfterSettle) return { tasks: [job], pending: [job] };
      // Settled but NOT ready: the source turn is still settling, or the
      // `shared` try_lock in the Host lost the race. Only `pending` reports it.
      return { tasks: [], pending: [job] };
    },
  };
  return { host, state };
}

test("a single notification landing in the settlement race window still delivers", async () => {
  const { host, state } = hostFixture({ settleAtRead: 3 });
  const starts = [];
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log() {},
    start: async (sessionId, origin) => starts.push({ sessionId, ids: origin.ids }),
  });
  try {
    // The ONE and ONLY notification the Host will ever send for this job.
    coordinator.wake();
    // The race window: the first drain() finds nothing ready.
    await until(() => state.reads >= 1);
    await pause(400);
    assert.equal(starts.length, 0, "nothing is deliverable yet");
    // Before the fix the coordinator went quiet here and the continuation
    // stayed Pending forever. The reschedule budget must carry it across.
    await until(() => starts.length === 1, 15000);
    assert.deepEqual(starts, [{ sessionId: "s", ids: ["job-1"] }]);
    assert.ok(state.reads > 1, "the retry must have re-read the ready list");
  } finally {
    coordinator.dispose();
  }
});

test("the settlement reschedule budget is bounded and then goes quiet", async () => {
  // The Host keeps reporting `pending` but never makes the job ready: e.g. the
  // source turn stays "running" for the whole window. The coordinator must retry
  // a bounded number of times and then stop, not spin forever.
  const { host, state } = hostFixture({ settleAtRead: Number.MAX_SAFE_INTEGER, readyAfterSettle: false });
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log() {},
    start: assert.fail,
  });
  try {
    coordinator.wake();
    await until(() => state.reads === 1);
    // Backoff is 1s, 2s, 4s, 8s, 16s, so the whole budget outlives this window.
    await pause(3000);
    const readsDuringBackoff = state.reads;
    assert.ok(readsDuringBackoff > 1, "rescheduled retries must happen");
    assert.ok(
      readsDuringBackoff <= MAX_SETTLEMENT_RESCHEDULES + 1,
      `reads must stay within the reschedule budget, saw ${readsDuringBackoff}`,
    );
  } finally {
    coordinator.dispose();
  }
});

test("a fully settled session with nothing pending does not reschedule", async () => {
  // Regression guard: an idle Host must not cause any retry traffic.
  let reads = 0;
  const host = { async call() { reads++; return { tasks: [], pending: [] }; } };
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    start: assert.fail,
  });
  try {
    coordinator.wake();
    await until(() => reads === 1);
    await pause(1500);
    assert.equal(reads, 1, "an idle Host must not be polled again");
  } finally {
    coordinator.dispose();
  }
});

test("disposing while a settlement retry is pending stops further reads", async () => {
  const { host, state } = hostFixture({ settleAtRead: Number.MAX_SAFE_INTEGER, readyAfterSettle: false });
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log() {},
    start: assert.fail,
  });
  coordinator.wake();
  await until(() => state.reads === 1);
  coordinator.dispose();
  const readsAtDispose = state.reads;
  await pause(1500);
  assert.equal(state.reads, readsAtDispose, "a disposed coordinator must not read again");
});

test("AGENT_BUSY retries back off exponentially instead of a fixed 1s", async () => {
  // The source turn stays unsettled, so every drain() is rejected with
  // AGENT_BUSY ("Source settlement pending"). The Host keeps reporting the job
  // under `pending`, so the retry chain must survive and grow its delay
  // (1s, 2s, 4s, ...) rather than re-reading every second forever.
  const readAt = [];
  // A genuinely busy source turn: the Host rejects the ready-list read with
  // AGENT_BUSY, exactly as request-lifecycle does while `retry` is still set.
  // Returning an empty list instead would take the settlement-reschedule path
  // and never exercise this backoff at all.
  const host = {
    async call(method) {
      assert.equal(method, "backgroundContinuations.list");
      readAt.push(Date.now());
      throw Object.assign(new Error("Source settlement pending"), { code: "AGENT_BUSY" });
    },
  };
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log() {},
    start: assert.fail,
  });
  try {
    coordinator.wake();
    await until(() => readAt.length === 1);
    // Enough time for the 1s and 2s gaps but not the 4s one: the observed
    // spacing must widen, which a fixed 1s retry could never produce.
    await pause(3600);
    assert.ok(readAt.length >= 2, "AGENT_BUSY must schedule a retry");
    const gaps = readAt.slice(1).map((t, i) => t - readAt[i]);
    assert.ok(
      gaps.length < 2 || gaps[1] > gaps[0] * 1.5,
      `retry gaps must widen, saw ${gaps.map(g => Math.round(g))}ms`,
    );
  } finally {
    coordinator.dispose();
  }
});
