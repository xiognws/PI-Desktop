/**
 * Waiting for the in-app gateways before a turn resolves its provider.
 *
 * The gate exists for one window: the boot, where the provider row still names
 * the loopback port a previous run used until this run's gateway has answered.
 * These tests pin the two halves of that contract — a wait that ends when the
 * gateways serve, and a wait that is bounded so a gateway which will not start
 * fails the turn instead of holding the composer.
 */
import assert from "node:assert/strict";

import test from "node:test";

const { awaitInAppGateways, IN_APP_GATEWAY_READY_TIMEOUT_MS } = await import(
  "../electron/main/providers/gateway-readiness.ts"
);

test("a serving gateway costs no wait and says nothing", async () => {
  const logs = [];
  const result = await awaitInAppGateways({
    ensure: async () => {},
    log: (level, message, data) => logs.push({ level, message, data }),
  });
  assert.equal(result.served, true);
  assert.equal(logs.length, 0, "the steady-state path must stay silent");
});

test("a long wait is reported at info, once", async () => {
  const logs = [];
  let clock = 1_000;
  const result = await awaitInAppGateways({
    ensure: async () => {
      clock += 2_400;
    },
    log: (level, message, data) => logs.push({ level, message, data }),
    now: () => clock,
  });
  assert.equal(result.served, true);
  assert.equal(result.waitedMs >= 1_000, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "info");
  assert.match(logs[0].message, /waited for the in-app gateway/);
});

test("a gateway that never answers the boot is waited for, then let go", async () => {
  const logs = [];
  const startedAt = Date.now();
  const result = await awaitInAppGateways({
    ensure: () => new Promise(() => {}),
    log: (level, message, data) => logs.push({ level, message, data }),
    timeoutMs: 40,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.served, false, "the turn proceeds without a serving gateway");
  assert.ok(elapsed < 2_000, `the wait must be bounded (took ${elapsed}ms)`);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "warn");
  assert.equal(logs[0].data.timeoutMs, 40);
});

test("a failed gateway start is reported and does not abort the turn", async () => {
  const logs = [];
  const result = await awaitInAppGateways({
    ensure: async () => {
      throw new Error("EADDRINUSE 18765");
    },
    log: (level, message, data) => logs.push({ level, message, data }),
  });
  assert.equal(result.served, false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "warn");
  assert.match(String(logs[0].data.error), /EADDRINUSE/);
});

test("the default budget is minutes, not milliseconds", () => {
  // A boot that has to wait out a slow host handshake took 41 s in the field;
  // a budget below that would time out exactly when the wait is worth having.
  assert.ok(IN_APP_GATEWAY_READY_TIMEOUT_MS >= 20_000);
});
