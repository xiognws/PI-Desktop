/**
 * Quick contract for the bridge's startup `warmup()` hook (ADR 0417).
 *
 * Pinned here:
 *   - `warmup()` calls the optional `warmupSuperAgent` stub exactly once;
 *   - a throwing stub is swallowed — `warmup()` never rejects;
 *   - a bridge built without the optional stub is a no-op.
 *
 * No Electron, no sidecar, no model: the stub records the call only.
 *
 * Run with:
 *   node --test --test-timeout=120000 electron/test/super-agent-bridge-warmup.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { createSuperAgentBridge } = await import("../main/super-agent-bridge.ts");

function makeCalls(overrides = {}) {
  return {
    configureSuperAgent: async () => ({}),
    submitSuperAgentTrigger: async () => ({ outcome: "Queued" }),
    pumpSuperAgent: async () => ({}),
    ...overrides,
  };
}

const log = () => {};

test("warmup() calls the optional warmupSuperAgent stub exactly once", async () => {
  const callsSeen = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      warmupSuperAgent: async (params) => {
        callsSeen.push(params);
        return { ok: true };
      },
    }),
    log,
  });

  await bridge.warmup();

  assert.equal(callsSeen.length, 1, "stub must be called exactly once");
});

test("warmup() swallows a throwing warmupSuperAgent stub", async () => {
  const callsSeen = [];
  const bridge = createSuperAgentBridge({
    calls: makeCalls({
      warmupSuperAgent: async (params) => {
        callsSeen.push(params);
        throw new Error("sidecar not ready");
      },
    }),
    log,
  });

  await assert.doesNotReject(() => bridge.warmup());
  assert.equal(callsSeen.length, 1, "stub must still be called exactly once");
});

test("warmup() is a no-op when the stub is absent", async () => {
  const bridge = createSuperAgentBridge({ calls: makeCalls(), log });
  await assert.doesNotReject(() => bridge.warmup());
});
