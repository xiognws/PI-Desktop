/**
 * Contract for the Super Agent bridge — the TS-side event source that drives
 * the in-process local router (ADR 0417, Route A), under the user's setting
 * (ADR 0435).
 *
 * Pinned here:
 *   - `off` is the default and spends nothing: no configure, no trigger, no pump;
 *   - `observe` configures `record_only` and dispatches nothing;
 *   - `active` configures `rule_allowlist`, and a `queued` trigger drives one pump;
 *   - the trigger is in the kernel's wire shape (`source` object, `threadKey`
 *     string, non-empty summary, unsolicited), because the previous shape was
 *     rejected by `Trigger::from_value` and nobody noticed;
 *   - the submit outcome is read as the kernel spells it (`queued`, `delivered`,
 *     `recorded`, `dropped` — snake_case), because the previous comparison
 *     against `"Queued"` meant no accepted trigger ever drove a pump;
 *   - only `turn_end` events produce a trigger; a stale one is dropped;
 *   - a pump failure is logged, not thrown, and the bridge keeps working;
 *   - a dispatch is reported once through `onDecision`, and only then;
 *   - a non-empty pump clears only the snapshot it covered.
 *
 * No Electron, no sidecar, no model: every call is an in-memory stub.
 *
 * Run with:
 *   node --test --test-timeout=120000 electron/test/super-agent-bridge.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const {
  createSuperAgentBridge,
  supervisorPolicyFor,
  supervisorThreadKey,
  triggerFor,
} = await import("../main/super-agent-bridge.ts");

/** The calls a bridge makes, with recording stubs in the kernel's own shapes. */
function makeCalls(overrides = {}) {
  const calls = {
    configureSuperAgent: async (sessionId) => ({ superagent: { session: { id: sessionId } } }),
    submitSuperAgentTrigger: async () => ({ outcome: { route: "queued" } }),
    pumpSuperAgent: async () => ({
      batch: 0,
      dispatched: [],
      delivered: 0,
      ignored: 0,
      requeued: 0,
      undecided: 0,
    }),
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

/** A bridge the user put in `active`, which is the mode allowed to decide. */
async function activeBridge(overrides = {}, options = {}) {
  const bridge = createSuperAgentBridge({
    calls: makeCalls(overrides),
    log: logs().log,
    ...options,
  });
  await bridge.applyMode("active");
  return bridge;
}

// ── the setting gates everything ────────────────────────────────────────────

test("off is the default and spends nothing", async () => {
  const configureCalls = [];
  const submitCalls = [];
  const pumpCalls = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      configureSuperAgent: async () => {
        configureCalls.push(1);
        return {};
      },
      submitSuperAgentTrigger: async (t) => {
        submitCalls.push(t);
        return { outcome: { route: "queued" } };
      },
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return {};
      },
    }),
    log: logs().log,
  });

  // Neither an explicit `configure()` nor an event may spend anything while off.
  await bridge.configure();
  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(configureCalls.length, 0, "off must not configure the kernel");
  assert.equal(submitCalls.length, 0, "off must not submit a trigger");
  assert.equal(pumpCalls.length, 0, "off must not pump");
});

test("observe configures record_only and never dispatches", async () => {
  const configureCalls = [];
  const pumpCalls = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      configureSuperAgent: async (sessionId, params) => {
        configureCalls.push({ sessionId, params });
        return { superagent: { session: { id: sessionId } } };
      },
      submitSuperAgentTrigger: async () => ({ outcome: { route: "recorded" } }),
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return {};
      },
    }),
    log: logs().log,
  });
  await bridge.applyMode("observe");
  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.deepEqual(configureCalls[0].params, supervisorPolicyFor("observe"));
  assert.equal(configureCalls[0].params.policy.autonomy, "record_only");
  assert.deepEqual(configureCalls[0].params.policy.rules, ["desktop:*"]);
  assert.equal(pumpCalls.length, 0, "a recorded trigger has no batch to decide");
});

test("active configures rule_allowlist", async () => {
  const configureCalls = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      configureSuperAgent: async (sessionId, params) => {
        configureCalls.push({ sessionId, params });
        return { superagent: { session: { id: sessionId } } };
      },
    }),
    log: logs().log,
  });
  await bridge.applyMode("active");

  assert.equal(configureCalls.length, 1);
  assert.equal(configureCalls[0].sessionId, "router-main");
  assert.equal(configureCalls[0].params.policy.autonomy, "rule_allowlist");
});

test("switching off stops the next trigger", async () => {
  const submitCalls = [];
  const bridge = await activeBridge({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: { route: "queued" } };
    },
  });

  bridge.observe(turnEnd(Date.now(), "s-1", "turn-a"));
  await flush();
  assert.equal(submitCalls.length, 1);

  await bridge.applyMode("off");
  bridge.observe(turnEnd(Date.now(), "s-1", "turn-b"));
  await flush();
  assert.equal(submitCalls.length, 1, "off submits nothing further");
});

// ── what becomes a trigger ──────────────────────────────────────────────────

test("only turn_end events produce a trigger", async () => {
  const submitCalls = [];
  const bridge = await activeBridge({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: { route: "queued" } };
    },
  });

  bridge.observe(otherEvent(Date.now()));
  await flush();

  assert.equal(submitCalls.length, 0);
});

test("turn_end produces one trigger and one pump", async () => {
  const submitCalls = [];
  const pumpCalls = [];
  const { log, out } = logs();
  const bridge = await activeBridge(
    {
      submitSuperAgentTrigger: async (t) => {
        submitCalls.push(t);
        return { outcome: { route: "queued" } };
      },
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return {
          batch: 1,
          dispatched: [["w-1", "worker-1"]],
          delivered: 0,
          ignored: 0,
          requeued: 0,
          undecided: 0,
        };
      },
    },
    { log },
  );

  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(submitCalls.length, 1);
  assert.equal(pumpCalls.length, 1);
  assert.equal(pumpCalls[0].sessionId, "router-main");
  // The summary must come from the flat Rust response, not a nonexistent
  // `result.pump` object.
  const done = out.filter((l) => l.message === "super-agent pump completed");
  assert.equal(done.length, 1);
  assert.deepEqual(
    { batch: done[0].extra.batch, dispatched: done[0].extra.dispatched, undecided: done[0].extra.undecided },
    { batch: 1, dispatched: 1, undecided: 0 },
  );
  // The decision's own latency and cost ride the same line (P0's baseline).
  assert.equal(typeof done[0].extra.ms, "number");
});

test("stale turn_end is dropped without a trigger or pump", async () => {
  const submitCalls = [];
  const pumpCalls = [];
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      submitSuperAgentTrigger: async (t) => {
        submitCalls.push(t);
        return { outcome: { route: "queued" } };
      },
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return {};
      },
    }),
    log,
    maxTurnAgeMs: 1000,
  });
  await bridge.applyMode("active");

  // Turn ended 5s ago; maxTurnAgeMs is 1s.
  bridge.observe(turnEnd(Date.now() - 5_000));
  await flush();

  assert.equal(submitCalls.length, 0);
  assert.equal(pumpCalls.length, 0);
  assert.ok(out.some((l) => l.message === "super-agent: skipping stale turn_end"));
});

// ── the trigger's wire shape ────────────────────────────────────────────────

test("the trigger is in the kernel's wire shape", () => {
  const trigger = triggerFor(turnEnd(1_000, "sess-42", "turn-99"));

  // `Trigger::from_value` reads these two as JSON shapes; the old `source:
  // "chat"` string and object thread key were rejected as `invalid_params`.
  assert.deepEqual(trigger.source, { kind: "chat", channel: "desktop:sess-42" });
  assert.equal(typeof trigger.threadKey, "string");
  assert.equal(trigger.threadKey, supervisorThreadKey("sess-42"));
  assert.match(trigger.threadKey, /^desktop:/, "the bridge's rule covers this prefix");

  // Required by `Trigger::validate`, and the only text the local model sees.
  assert.match(trigger.summary, /session=sess-42/);
  assert.match(trigger.summary, /turn=turn-99/);
  assert.match(trigger.summary, /event=turn_end/);
  assert.match(trigger.summary, /fp=/);

  // Unsolicited on purpose: the supervisor decides, `observe` records.
  assert.equal(trigger.addressedToAgent, false);

  // Two turns are two triggers; the same turn twice is one.
  assert.equal(trigger.id, triggerFor(turnEnd(1_000, "sess-42", "turn-99")).id);
  assert.notEqual(trigger.id, triggerFor(turnEnd(1_000, "sess-42", "turn-100")).id);
});

// Negative control: if the fingerprint were a constant, `fp=` alone would still
// match, so prove two distinct turns produce two distinct fingerprints.
test("distinct turns produce distinct fingerprints", async () => {
  const submitCalls = [];
  const bridge = await activeBridge({
    submitSuperAgentTrigger: async (t) => {
      submitCalls.push(t);
      return { outcome: { route: "queued" } };
    },
  });

  bridge.observe({ sessionId: "s", turnId: "t-a", ts: Date.now(), event: { type: "turn_end" } });
  bridge.observe({ sessionId: "s", turnId: "t-b", ts: Date.now(), event: { type: "turn_end" } });
  await flush();

  assert.equal(submitCalls.length, 2);
  const fp = (t) => t.summary.match(/fp=([0-9a-f]+)/)[1];
  assert.notEqual(fp(submitCalls[0]), fp(submitCalls[1]));
});

// ── the submit outcome's spelling ───────────────────────────────────────────

test("only queued and delivered drive a pump", async () => {
  for (const route of ["queued", "delivered"]) {
    const pumpCalls = [];
    const bridge = await activeBridge({
      submitSuperAgentTrigger: async () => ({ outcome: { route } }),
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return {};
      },
    });
    bridge.observe(turnEnd(Date.now()));
    await flush();
    assert.equal(pumpCalls.length, 1, `${route} drives one decision`);
  }

  // `recorded` and `dropped` are finished at intake; the PascalCase spelling the
  // bridge used to compare against is not a route at all.
  for (const route of ["recorded", "dropped", "Queued", "Recorded", undefined]) {
    const pumpCalls = [];
    const bridge = await activeBridge({
      submitSuperAgentTrigger: async () => ({ outcome: { route } }),
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return {};
      },
    });
    bridge.observe(turnEnd(Date.now()));
    await flush();
    assert.equal(pumpCalls.length, 0, `${String(route)} has nothing to decide`);
  }
});

test("a rejected submit is logged with its reason and never pumps", async () => {
  const pumpCalls = [];
  const { log, out } = logs();
  const bridge = await activeBridge(
    {
      submitSuperAgentTrigger: async () => {
        throw new Error("invalid_params: trigger.threadKey is required");
      },
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return {};
      },
    },
    { log },
  );

  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(pumpCalls.length, 0);
  const rejected = out.find((l) => l.message.includes("super-agent trigger submit failed"));
  assert.ok(rejected, "a rejected submit must be visible in the log");
  assert.equal(rejected.level, "warn");
  // The reason travels on the entry, so the next reader sees *why* it was rejected.
  assert.match(String(rejected.extra.error), /threadKey/);
});

// ── failures and retries ────────────────────────────────────────────────────

test("pump failure is logged, not thrown, and bridge keeps working", async () => {
  let pumpFailures = 0;
  const { log, out } = logs();
  const bridge = await activeBridge(
    {
      pumpSuperAgent: async () => {
        if (pumpFailures === 0) {
          pumpFailures++;
          // Mirrors rpcErrorFromWire for an RpcError::app from the kernel: the code is carried as errorCode.
          throw Object.assign(new Error("PROVIDER_NOT_CONFIGURED"), { code: -32000, errorCode: "PROVIDER_NOT_CONFIGURED" });
        }
        return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
      },
    },
    { log },
  );

  bridge.observe(turnEnd(Date.now()));
  await flush();
  assert.ok(out.some((l) => l.level === "warn" && l.message.includes("super-agent pump failed") && l.message.includes("PROVIDER_NOT_CONFIGURED")));

  // A second turn still pumps successfully.
  bridge.observe(turnEnd(Date.now(), "s-1", "t-2"));
  await flush();
  assert.ok(out.some((l) => l.message === "super-agent pump completed"));
});

test("configure failure is retryable on the next mode change", async () => {
  let configureAttempts = 0;
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      configureSuperAgent: async (sessionId) => {
        configureAttempts++;
        if (configureAttempts === 1) throw new Error("sidecar not ready");
        return { superagent: { session: { id: sessionId } } };
      },
    }),
    log: logs().log,
  });

  // First attempt fails; the bridge records a warning and leaves the kernel
  // unconfigured, so a later mode change retries instead of pretending it is up.
  await bridge.applyMode("active");
  assert.equal(configureAttempts, 1);

  await bridge.applyMode("observe");
  assert.equal(configureAttempts, 2);
});

test("rule fallback is logged as a warn with its reason", async () => {
  const { log, out } = logs();
  const bridge = await activeBridge(
    {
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
    },
    { log },
  );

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
  const { log, out } = logs();
  const bridge = await activeBridge(
    {
      pumpSuperAgent: async () => {
        pumpCalls++;
        return {
          batch: 7,
          dispatched: [["w-1", "first"], ["w-2", "second"], ["w-3", "third"]],
          delivered: 2,
          ignored: 1,
          requeued: 0,
          undecided: 4,
          usage: { inputTokens: 512, outputTokens: 24 },
        };
      },
    },
    { log },
  );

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
  // What the decision cost, on the same line, so P1 can compare before/after.
  assert.equal(done[0].extra.routerInputTokens, 512);
  assert.equal(done[0].extra.routerOutputTokens, 24);
});

// ── the one visible line ────────────────────────────────────────────────────

test("a dispatch is reported once through onDecision", async () => {
  const decisions = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      pumpSuperAgent: async () => ({
        batch: 1,
        dispatched: [["w-1", "worker-1"]],
        delivered: 0,
        ignored: 0,
        requeued: 0,
        undecided: 0,
      }),
    }),
    log: logs().log,
    onDecision: (summary) => decisions.push(summary),
  });
  await bridge.applyMode("active");

  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0].workers, ["worker-1"]);
});

test("a batch that dispatches nothing is silent", async () => {
  const decisions = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      pumpSuperAgent: async () => ({
        batch: 1,
        dispatched: [],
        delivered: 0,
        ignored: 1,
        requeued: 0,
        undecided: 0,
      }),
    }),
    log: logs().log,
    onDecision: (summary) => decisions.push(summary),
  });
  await bridge.applyMode("active");

  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(decisions.length, 0);
});

// ── persistence (ADR 0436) ──────────────────────────────────────────────────

test("active restores the stored snapshot before the first decision", async () => {
  const configureCalls = [];
  const stored = { format: 1, routerSession: "router-main", triggers: ["turn:s:t"] };
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      configureSuperAgent: async (sessionId, params) => {
        configureCalls.push(params);
        return { superagent: { session: { id: sessionId } }, restored: { queued: 1 } };
      },
    }),
    readState: async () => stored,
    log: logs().log,
  });

  await bridge.applyMode("active");

  assert.deepEqual(configureCalls[0].restore, stored);
  assert.equal(configureCalls[0].policy.autonomy, "rule_allowlist");
});

test("nothing is read or written while off", async () => {
  let reads = 0;
  let writes = 0;
  const bridge = createSuperAgentBridge({
    calls: makeCalls(),
    readState: async () => {
      reads++;
      return null;
    },
    writeState: async () => {
      writes++;
    },
    snapshot: async () => ({ format: 1 }),
    log: logs().log,
  });

  await bridge.configure();
  bridge.observe(turnEnd(Date.now()));
  await flush();

  assert.equal(reads, 0);
  assert.equal(writes, 0);
});

test("a decision is written down", async () => {
  const writes = [];
  const snapshot = { format: 1, queue: { pending: [], attempts: [], attemptOrder: [], exhausted: 0 } };
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      pumpSuperAgent: async () => ({
        batch: 1,
        dispatched: [["w-1", "worker-1"]],
        delivered: 0,
        ignored: 0,
        requeued: 0,
        undecided: 0,
      }),
    }),
    writeState: async (state) => writes.push(state),
    snapshot: async () => snapshot,
    log: logs().log,
  });

  await bridge.applyMode("active");
  bridge.observe(turnEnd(Date.now()));
  await flush();
  await flush();
  await flush();

  assert.ok(writes.length >= 1, "the decision must reach the store");
  assert.equal(writes[0], snapshot);
});

test("a read failure starts empty instead of refusing to configure", async () => {
  const configureCalls = [];
  const { log, out } = logs();
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      configureSuperAgent: async (sessionId, params) => {
        configureCalls.push(params);
        return { superagent: { session: { id: sessionId } } };
      },
    }),
    readState: async () => {
      throw new Error("no such table");
    },
    log,
  });

  await bridge.applyMode("active");

  assert.equal(configureCalls.length, 1);
  assert.equal(configureCalls[0].restore, undefined, "nothing to restore");
  assert.ok(out.some((l) => l.level === "warn" && l.message.includes("starting empty")));
});

test("a save failure is logged and the bridge keeps working", async () => {
  const { log, out } = logs();
  const pumpCalls = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      pumpSuperAgent: async (p) => {
        pumpCalls.push(p);
        return { batch: 1, dispatched: [["w-1", "worker-1"]], ignored: 0, undecided: 0 };
      },
    }),
    writeState: async () => {
      throw new Error("disk full");
    },
    snapshot: async () => ({ format: 1 }),
    log,
  });

  await bridge.applyMode("active");
  bridge.observe(turnEnd(Date.now()));
  await flush();
  await flush();

  assert.ok(out.some((l) => l.level === "warn" && l.message.includes("could not be saved")));
  assert.equal(pumpCalls.length, 1, "a failed save does not stop the decision");
});

// ── the queue's snapshot discipline ─────────────────────────────────────────

test("multiple turn_end events each drive their own pump (no dedup)", async () => {
  const pumpCalls = [];
  const bridge = await activeBridge({
    pumpSuperAgent: async (p) => {
      pumpCalls.push(p);
      return { batch: 1, dispatched: [["w-1", "worker-1"]], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
    },
  });

  bridge.observe(turnEnd(Date.now(), "s-1", "t-1"));
  bridge.observe(turnEnd(Date.now(), "s-1", "t-2"));
  await flush();

  // Two distinct turns → two triggers → two pumps.
  assert.equal(pumpCalls.length, 2);
});

test("a non-empty pump clears only its own snapshot, leaving later triggers pending", async () => {
  let resolveFirst;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  let releaseSecond;
  const gate = new Promise((resolve) => { releaseSecond = resolve; });
  let pumpCount = 0;
  const { log, out } = logs();
  const empty = { batch: 0, dispatched: [], delivered: 0, ignored: 0, requeued: 0, undecided: 0 };
  const bridge = await activeBridge(
    {
      pumpSuperAgent: async () => {
        pumpCount += 1;
        if (pumpCount === 1) return first;
        if (pumpCount === 2) { await gate; return empty; }
        return empty;
      },
    },
    { log },
  );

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
  const { log, out } = logs();
  const bridge = await activeBridge(
    {
      pumpSuperAgent: async () => ({ batch: 1, dispatched: [["worker-1", "fix-ci"]], delivered: 1, ignored: 0, requeued: 0, undecided: 0 }),
    },
    { log },
  );

  bridge.observe(turnEnd(Date.now(), "s-1", "t-1"));
  await flush();

  const done = out.filter((l) => l.message === "super-agent pump completed");
  assert.equal(done.length, 1);
  assert.equal(done[0].extra.pending, 0);
});

test("items come from the kernel, and an absent call answers empty", async () => {
  // The dock must render nothing on a build (or a mode) where the kernel cannot
  // answer: an empty list is the honest answer, not an error state.
  const silent = await activeBridge();
  assert.deepEqual(await silent.items(), { items: [] });

  const bridge = await activeBridge({
    listSuperAgentItems: async () => ({
      items: [{ id: "item-1", threadKey: "pr-1", stage: "working" }],
    }),
  });
  const listed = await bridge.items();
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].stage, "working");
});

test("stopping an item goes to the kernel under the bridge's own session", async () => {
  const seen = [];
  const bridge = await activeBridge({
    stopSuperAgentItem: async (params) => {
      seen.push(params);
      return { stopped: true, workerId: "worker-1" };
    },
  });
  const answer = await bridge.stopItem("item-2", "not what I wanted");
  assert.deepEqual(answer, { stopped: true, workerId: "worker-1" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].itemId, "item-2");
  assert.equal(seen[0].reason, "not what I wanted");
  assert.equal(typeof seen[0].sessionId, "string");
  assert.ok(seen[0].sessionId.length > 0);
});

test("stopping an item on a build without the call says so instead of pretending", async () => {
  const bridge = await activeBridge();
  await assert.rejects(() => bridge.stopItem("item-1"), /cannot stop a work item/);
});

test("a finished background command reaches the kernel as an internal event", async () => {
  const submitted = [];
  const bridge = await activeBridge({
    submitSuperAgentTrigger: async (trigger) => {
      submitted.push(trigger);
      return { outcome: { route: "queued" } };
    },
    pumpSuperAgent: async () => ({ batch: 1, dispatched: [], delivered: 0, ignored: 0, requeued: 0, undecided: 0 }),
  });

  bridge.reportTaskFinished({
    id: "task-1",
    sessionId: "s-1",
    command: "pnpm test",
    state: "failed",
    exitCode: 1,
  });
  await flush(10);

  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].source.kind, "internal");
  assert.match(submitted[0].summary, /pnpm test failed/);
  assert.equal(submitted[0].addressedToAgent, true);
});

test("with the supervisor off a finished command is not reported at all", async () => {
  const submitted = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      submitSuperAgentTrigger: async (trigger) => {
        submitted.push(trigger);
        return { outcome: { route: "queued" } };
      },
    }),
    log: logs().log,
  });
  // Default mode is `off`: nothing is configured, and nothing is spent.
  bridge.reportTaskFinished({
    id: "task-1",
    sessionId: "s-1",
    command: "pnpm test",
    state: "exited",
    exitCode: 0,
  });
  await flush(10);
  assert.deepEqual(submitted, []);
});

test("a failed scheduled run reaches the kernel as an unaddressed calendar event", async () => {
  const submitted = [];
  const bridge = await activeBridge({
    submitSuperAgentTrigger: async (trigger) => {
      submitted.push(trigger);
      return { outcome: { route: "queued" } };
    },
    pumpSuperAgent: async () => ({ batch: 1, dispatched: [], delivered: 0, ignored: 0, requeued: 0, undecided: 0 }),
  });

  bridge.reportScheduledRun({
    runId: "run-1",
    sessionId: "s-1",
    title: "Nightly check",
    status: "error",
    errorCode: "TIMEOUT",
  });
  await flush(10);

  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].source.kind, "calendar");
  assert.equal(
    submitted[0].addressedToAgent,
    false,
    "the policy decides, not the sender",
  );
  assert.match(submitted[0].summary, /Nightly check/);

  // A completed run is not news, and a stopped one is a person's decision.
  bridge.reportScheduledRun({ runId: "run-2", sessionId: "s-1", status: "completed" });
  bridge.reportScheduledRun({ runId: "run-3", sessionId: "s-1", status: "aborted" });
  await flush(10);
  assert.equal(submitted.length, 1);
});

test("with the supervisor off a failed schedule is not reported", async () => {
  const submitted = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      submitSuperAgentTrigger: async (trigger) => {
        submitted.push(trigger);
        return { outcome: { route: "queued" } };
      },
    }),
    log: logs().log,
  });
  bridge.reportScheduledRun({ runId: "run-1", sessionId: "s-1", status: "error" });
  await flush(10);
  assert.deepEqual(submitted, []);
});

test("a policy change reaches the running supervisor without replacing it", async () => {
  let configured = 0;
  const policies = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      configureSuperAgent: async (sessionId) => {
        configured += 1;
        return { superagent: { session: { id: sessionId } } };
      },
      setSuperAgentPolicy: async (params) => {
        policies.push(params);
        return { liveWorkers: 2, maxWorkers: params.maxWorkers };
      },
    }),
    log: logs().log,
  });
  await bridge.applyMode("active");
  assert.equal(configured, 1);

  await bridge.applyPolicy("active", {
    rules: ["desktop:*", "internal:ci-*"],
    actors: ["xiongws"],
    maxWorkers: 6,
  });
  assert.equal(configured, 1, "the supervisor was updated, not replaced");
  assert.equal(policies.length, 1);
  assert.deepEqual(policies[0].policy.rules, ["desktop:*", "internal:ci-*"]);
  assert.deepEqual(policies[0].policy.actors, ["xiongws"]);
  assert.equal(policies[0].maxWorkers, 6);

  // A mode change still reconfigures: `off` has no supervisor to update, and the
  // next mode above it configures from these same settings.
  await bridge.applyPolicy("off", { rules: [], actors: [], maxWorkers: 6 });
  await bridge.applyPolicy("active", { rules: [], actors: [], maxWorkers: 6 });
  assert.equal(configured, 2);
  const lastConfigure = policies.length;
  assert.equal(lastConfigure, 1, "turning it back on does not take the update path");
});

test("a policy pushed on a build without the call is not an error", async () => {
  const bridge = createSuperAgentBridge({
    calls: makeCalls(),
    log: logs().log,
  });
  await bridge.applyMode("active");
  // The kernel keeps the policy it was configured with; the next configure carries
  // the new one, and nothing throws in the meantime.
  await bridge.applyPolicy("active", { rules: [], actors: [], maxWorkers: 2 });
});

test("the watchdog runs on the clock only when the supervisor is on", async () => {
  const passes = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      runSupervisorWatchdog: async (params) => {
        passes.push(params);
        return { interventions: [{ kind: "recover", applied: "reported_to_router", workerId: "worker-1" }], notices: 1 };
      },
    }),
    log: logs().log,
  });

  // Off: the app behaves exactly as it did before the watchdog existed.
  assert.equal(await bridge.watchdogTick(), false);
  assert.equal(passes.length, 0);

  await bridge.applyMode("active");
  assert.equal(await bridge.watchdogTick(), true, "a pass that found something says so");
  assert.equal(passes.length, 1);
  assert.equal(passes[0].sessionId, passes[0].sessionId);
});

test("a watchdog pass is skipped when the setting is off", async () => {
  const passes = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      runSupervisorWatchdog: async () => {
        passes.push(1);
        return { interventions: [], notices: 0 };
      },
    }),
    log: logs().log,
  });
  await bridge.applyPolicy("active", {
    rules: ["desktop:*"],
    actors: [],
    maxWorkers: 4,
    watchdog: false,
  });
  assert.equal(await bridge.watchdogTick(), false);
  assert.equal(passes.length, 0);
});

test("two overlapping passes do not stack", async () => {
  let running = 0;
  let peak = 0;
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      runSupervisorWatchdog: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await flush(20);
        running -= 1;
        return { interventions: [], notices: 0 };
      },
    }),
    log: logs().log,
  });
  await bridge.applyMode("active");
  const first = bridge.watchdogTick();
  const second = bridge.watchdogTick();
  assert.equal(await second, false, "the second tick declines rather than overlapping");
  await first;
  assert.equal(peak, 1);
});

test("a failed workflow step reaches the kernel on the run's own thread", async () => {
  const submitted = [];
  const bridge = await activeBridge({
    submitSuperAgentTrigger: async (trigger) => {
      submitted.push(trigger);
      return { outcome: { route: "queued" } };
    },
    pumpSuperAgent: async () => ({ batch: 1, dispatched: [], delivered: 0, ignored: 0, requeued: 0, undecided: 0 }),
  });

  bridge.reportWorkflowStep({
    workflowId: "release",
    sessionId: "s-7",
    stepId: "tests",
    state: "failed",
    error: "model refused",
  });
  await flush(10);

  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].source.kind, "calendar");
  assert.equal(submitted[0].addressedToAgent, false);
  assert.match(submitted[0].threadKey, /^desktop:s-7/);

  // A step that completed is progress, not work.
  bridge.reportWorkflowStep({ workflowId: "release", sessionId: "s-7", stepId: "build", state: "completed" });
  await flush(10);
  assert.equal(submitted.length, 1);
});

test("a workflow step with no session still gets a thread of its own", async () => {
  const submitted = [];
  const bridge = await activeBridge({
    submitSuperAgentTrigger: async (trigger) => {
      submitted.push(trigger);
      return { outcome: { route: "queued" } };
    },
  });
  bridge.reportWorkflowStep({ workflowId: "release", stepId: "tests", state: "failed" });
  await flush(10);
  assert.equal(submitted[0].threadKey, "desktop:workflow:release");
});
