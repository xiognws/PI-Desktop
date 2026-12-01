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
    pumpSuperAgent: async () => ({ pump: { routed: 1, pending: 0 } }),
    ...overrides,
  };
  return calls;
}

function logs() {
  const out = [];
  return {
    out,
    log: (level, message, extra) => out.push({ level, message, extra }),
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
      return { pump: { routed: 1, pending: 0 } };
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
      return { pump: { routed: 1, pending: 0 } };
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
      return { pump: { routed: 1, pending: 0 } };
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
  // The bridge logged the pump completion.
  assert.ok(out.some((l) => l.message === "super-agent pump completed"));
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
      return { pump: { routed: 1, pending: 0 } };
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
      return { pump: { routed: 1, pending: 0 } };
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
        throw new Error("sidecar gone");
      }
      return { pump: { routed: 1, pending: 0 } };
    },
  });
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({ calls, log });
  await bridge.configure();

  bridge.observe(turnEnd(Date.now()));
  await flush();
  assert.ok(out.some((l) => l.message.includes("super-agent pump failed; triggers kept")));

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
      return { pump: { routed: 1, pending: 0 } };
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
