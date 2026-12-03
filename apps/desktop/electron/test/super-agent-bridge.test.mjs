/**
 * Contract for the Super Agent bridge — the TS-side event source that drives
 * the in-process local router (ADR 0417, Route A).
 *
 * Pinned here:
 *   - the bridge is a no-op until `configure()` resolves;
 *   - only `turn_end` events produce a trigger; any other event is ignored;
 *   - a stale `turn_end` (older than `maxTurnAgeMs`) is dropped, not submitted;
 *   - each submitted trigger drives exactly one `pumpSuperAgent`;
 *   - a `Queued` / `Recorded` outcome from `superagent.trigger` advances the
 *     bridge; anything else (Dropped, error) does not;
 *   - a pump failure is logged, not thrown, and the bridge keeps working.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { createSuperAgentBridge } = await import("../main/super-agent-bridge.ts");

function makeCalls(overrides = {}) {
  const calls = {
    configureSuperAgent: async () => ({ superagent: { session: { id: "router-main" } } }),
    submitSuperAgentTrigger: async () => ({ outcome: "Queued" }),
    pumpSuperAgent: async () => ({ batch: 0, dispatched: [], delivered: 0, ignored: 0, requeued: 0, undecided: 0 }),
    ...overrides,
  };
  return calls;
}

function logs() {
  const out = [];
  return {
    out,
    log: (level, message, extra) => out.push({ level, message, extra: { ...extra } }),
  };
}

/** Build a `turn_end` envelope with the given ts (ms since epoch). */
function turnEnd(ts, sessionId = "s-1", turnId = "t-1") {
  return { sessionId, turnId, ts, event: { type: "turn_end" } };
}

function otherEvent(ts, sessionId = "s-1") {
  return { sessionId, turnId: "t-1", ts, event: { type: "message_start", message: {} } };
}

async function flush(ms = 5) {
  await new Promise((r) => setTimeout(r, ms));
}

test("bridge is inert before configure()", async () => {
  const submitCalls = [];
  const pumpCalls = [];
  const calls = makeCalls({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: "Queued" };
    },
    pumpSuperAgent: async (p) => {
      pumpCalls.push(p);
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const bridge = createSuperAgentBridge({ calls, log: logs().log });

  bridge.observe(turnEnd(Date.now()));
  await flush();

  // Not configured, so neither the trigger nor the pump fired.
  assert.equal(submitCalls.length, 0);
  assert.equal(pumpCalls.length, 0);
});

test("only turn_end events produce a trigger", async () => {
  const submitCalls = [];
  const pumpCalls = [];
  const calls = makeCalls({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: "Queued" };
    },
    pumpSuperAgent: async (p) => {
      pumpCalls.push(p);
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const bridge = createSuperAgentBridge({ calls, log: logs().log });
  await bridge.configure();

  bridge.observe(otherEvent(Date.now()));
  await flush();

  assert.equal(submitCalls.length, 0);
  assert.equal(pumpCalls.length, 0);
});

test("turn_end produces one trigger and one pump", async () => {
  const submitCalls = [];
  const pumpCalls = [];
  const calls = makeCalls({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: "Queued" };
    },
    pumpSuperAgent: async (p) => {
      pumpCalls.push(p);
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(submitCalls.length, 1);
  assert.equal(pumpCalls.length, 1);
  assert.equal(pumpCalls[0].sessionId, "router-main");
  assert.equal(submitCalls[0].source, "chat");
  assert.equal(submitCalls[0].threadKey.source, "chat");
  assert.match(submitCalls[0].content, /event=turn_end/);
  assert.match(submitCalls[0].content, /fp=/);
  // The summary must come from the flat Rust response, not a nonexistent
  // `result.pump` object.
  const done = out.filter((l) => l.message === "super-agent pump completed");
  assert.equal(done.length, 1);
  assert.deepEqual(
    { batch: done[0].extra.batch, dispatched: done[0].extra.dispatched, undecided: done[0].extra.undecided },
    { batch: 1, dispatched: 1, undecided: 0 },
  );
});

test("stale turn_end is dropped without a trigger or pump", async () => {
  const submitCalls = [];
  const pumpCalls = [];
  const calls = makeCalls({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: "Queued" };
    },
    pumpSuperAgent: async (p) => {
      pumpCalls.push(p);
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log, maxTurnAgeMs: 1000 });
  await bridge.configure();

  // Turn ended 5s ago; maxTurnAgeMs is 1s.
  bridge.observe(turnEnd(Date.now() - 5_000));
  await flush();

  assert.equal(submitCalls.length, 0);
  assert.equal(pumpCalls.length, 0);
  assert.ok(out.some((l) => l.message === "super-agent: skipping stale turn_end"));
});

test("non-Queued trigger outcome does not drive a pump", async () => {
  const pumpCalls = [];
  const calls = makeCalls({
    submitSuperAgentTrigger: async () => ({ outcome: "Dropped" }),
    pumpSuperAgent: async (p) => {
      pumpCalls.push(p);
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const bridge = createSuperAgentBridge({ calls, log: logs().log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(pumpCalls.length, 0);
});

test("pump failure is logged, not thrown, and bridge keeps working", async () => {
  let pumpFailures = 0;
  const calls = makeCalls({
    pumpSuperAgent: async () => {
      if (pumpFailures === 0) {
        pumpFailures++;
        // Mirrors rpcErrorFromWire for an RpcError::app from the kernel: the code is carried as errorCode.
        throw Object.assign(new Error("PROVIDER_NOT_CONFIGURED"), { code: -32000, errorCode: "PROVIDER_NOT_CONFIGURED" });
      }
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now()));
  await flush();
  assert.ok(out.some((l) => l.level === "warn" && l.message.includes("super-agent pump failed") && l.message.includes("PROVIDER_NOT_CONFIGURED")));

  // A second turn still pumps successfully.
  bridge.observe(turnEnd(Date.now()));
  await flush();
  assert.ok(out.some((l) => l.message === "super-agent pump completed"));
});

test("configure failure is retryable on the next configure() call", async () => {
  let configureAttempts = 0;
  const calls = makeCalls({
    configureSuperAgent: async () => {
      configureAttempts++;
      if (configureAttempts === 1) throw new Error("sidecar not ready");
      return { superagent: { session: { id: "router-main" } } };
    },
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });

  // First attempt fails; the bridge records a warning and resets so a later
  // call can retry.
  await bridge.configure();
  assert.equal(configureAttempts, 1);
  assert.ok(out.some((l) => l.message.includes("configure failed")));

  // A second configure attempt succeeds and the bridge is now live.
  await bridge.configure();
  assert.equal(configureAttempts, 2);
  // No second failure logged.
  assert.equal(
    out.filter((l) => l.message.includes("configure failed")).length,
    1,
  );
});

test("multiple turn_end events each drive their own pump (no dedup)", async () => {
  const pumpCalls = [];
  const calls = makeCalls({
    pumpSuperAgent: async (p) => {
      pumpCalls.push(p);
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const bridge = createSuperAgentBridge({ calls, log: logs().log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now(), "s-1", "t-1"));
  bridge.observe(turnEnd(Date.now(), "s-1", "t-2"));
  await flush();

  // Two distinct turns → two triggers → two pumps.
  assert.equal(pumpCalls.length, 2);
});

test("trigger carries the session and turn ids in its content", async () => {
  const submitCalls = [];
  const calls = makeCalls({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: "Queued" };
    },
  });
  const bridge = createSuperAgentBridge({ calls, log: logs().log });
  await bridge.configure();

  bridge.observe({ sessionId: "sess-42", turnId: "turn-99", ts: Date.now(), event: { type: "turn_end" } });
  await flush();

  assert.equal(submitCalls.length, 1);
  assert.match(submitCalls[0].content, /session=sess-42/);
  assert.match(submitCalls[0].content, /turn=turn-99/);
  assert.match(submitCalls[0].content, /event=turn_end/);
  assert.equal(submitCalls[0].sessionRef, "sess-42");
});

// Negative control: if the fingerprint were a constant, `fp=` alone would still
// match, so prove two distinct turns produce two distinct fingerprints.
test("distinct turns produce distinct fingerprints", async () => {
  const submitCalls = [];
  const calls = makeCalls({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: "Queued" };
    },
  });
  const bridge = createSuperAgentBridge({ calls, log: logs().log });
  await bridge.configure();

  bridge.observe({ sessionId: "s", turnId: "t-a", ts: Date.now(), event: { type: "turn_end" } });
  bridge.observe({ sessionId: "s", turnId: "t-b", ts: Date.now(), event: { type: "turn_end" } });
  await flush();

  assert.equal(submitCalls.length, 2);
  const fp = (t) => t.content.match(/fp=([0-9a-f]+)/)[1];
  assert.notEqual(fp(submitCalls[0]), fp(submitCalls[1]));
});

test("rule fallback is logged as a warn with its reason", async () => {
  const calls = makeCalls({
    pumpSuperAgent: async () => ({
      batch: 2,
      dispatched: [],
      delivered: 0,
      ignored: 1,
      requeued: 0,
      undecided: 1,
      fallback: "rules",
      reason: "router provider failed",
    }),
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now()));
  await flush();

  const warnings = out.filter((l) => l.level === "warn" && l.message.includes("fallback"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /not the local model/);
  assert.equal(warnings[0].extra.fallback, "rules");
  assert.equal(warnings[0].extra.reason, "router provider failed");
  assert.equal(warnings[0].extra.batch, 2);
  assert.equal(warnings[0].extra.undecided, 1);
});

test("pump summary counts come from the flat response", async () => {
  let pumpCalls = 0;
  const calls = makeCalls({
    pumpSuperAgent: async () => {
      pumpCalls++;
      return {
        batch: 7,
        dispatched: [["w-1", "first"], ["w-2", "second"], ["w-3", "third"]],
        delivered: 2,
        ignored: 1,
        requeued: 0,
        undecided: 4,
      };
    },
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(pumpCalls, 1);
  const done = out.filter((l) => l.message === "super-agent pump completed");
  assert.equal(done.length, 1);
  assert.equal(done[0].level, "info");
  assert.deepEqual(
    {
      batch: done[0].extra.batch,
      dispatched: done[0].extra.dispatched,
      ignored: done[0].extra.ignored,
      undecided: done[0].extra.undecided,
    },
    { batch: 7, dispatched: 3, ignored: 1, undecided: 4 },
  );
});
test("a non-empty pump clears only its own snapshot, leaving later triggers pending", async () => {
  let resolveFirst;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  let releaseSecond;
  const gate = new Promise((resolve) => { releaseSecond = resolve; });
  let pumpCount = 0;
  const calls = makeCalls({
    pumpSuperAgent: async () => {
      pumpCount += 1;
      if (pumpCount === 1) return first;
      if (pumpCount === 2) { await gate; return { batch: 0, dispatched: [], delivered: 0, ignored: 0, requeued: 0, undecided: 0 }; }
      return { batch: 0, dispatched: [], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now(), "s-1", "t-1"));
  await flush();
  assert.equal(pumpCount, 1);

  // T2 arrives while T1's pump is still in flight; its own pump is gated so we
  // can observe the queue after T1 resolves with a NON-empty batch.
  bridge.observe(turnEnd(Date.now(), "s-1", "t-2"));
  await flush();
  assert.equal(pumpCount, 2);

  resolveFirst({ batch: 1, dispatched: [["worker-1", "fix-ci"]], delivered: 1, ignored: 0, requeued: 0, undecided: 0 });
  await flush();

  // The old wholesale clear (pending = []) dropped T2 here: even though T2's
  // pump was already running, its marker would be gone and this third trigger
  // would leave the queue empty and produce a stale pending count.
  bridge.observe(turnEnd(Date.now(), "s-1", "t-3"));
  await flush();
  releaseSecond();
  await flush();
  await flush();
  await flush();

  const done = out.filter((l) => l.message === "super-agent pump completed");
  assert.equal(done.length, 3);
  assert.equal(pumpCount, 3);
  // T1's non-empty pump must leave T2's marker in the queue; under the old
  // wholesale clear this logged 0 and T2 was silently dropped.
  const t1 = done.find((l) => l.extra.batch === 1);
  assert.equal(t1.extra.pending, 1, "T2 stays pending after T1's non-empty batch");
  assert.deepEqual(done.filter((l) => l !== t1).map((l) => l.extra.pending), [0, 0], "no leaked/duplicated pending state");
});
test("logged pending count is zero after a successful non-empty pump", async () => {
  const calls = makeCalls({
    pumpSuperAgent: async () => ({ batch: 1, dispatched: [["worker-1", "fix-ci"]], delivered: 1, ignored: 0, requeued: 0, undecided: 0 }),
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now(), "s-1", "t-1"));
  await flush();

  const done = out.filter((l) => l.message === "super-agent pump completed");
  assert.equal(done.length, 1);
  assert.equal(done[0].extra.pending, 0);
});