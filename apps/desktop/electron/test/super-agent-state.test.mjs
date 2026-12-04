/**
 * The supervisor's snapshot seam (ADR 0436): host-core stores it, the kernel
 * exports it, and this module is the part that must never take the app down.
 *
 * Pinned here:
 *   - no host means no call at all (a shell without a host is a supported state);
 *   - a read failure is `null` — an empty supervisor, not a failed boot;
 *   - a write failure is `false` and a log line, because the next save replaces
 *     the document whole;
 *   - nothing is written when there is no document.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { readSupervisorState, writeSupervisorState, clearSupervisorState } = await import(
  "../main/super-agent-state.ts"
);

function host(overrides = {}) {
  const calls = [];
  return {
    calls,
    call: async (method, params) => {
      calls.push({ method, params });
      const handler = overrides[method];
      if (handler) return handler(params);
      return undefined;
    },
  };
}

function logs() {
  const out = [];
  return { out, log: (level, message, extra) => out.push({ level, message, extra }) };
}

test("a read without a host never calls anything", async () => {
  const { out } = logs();
  const state = await readSupervisorState(null, "router-main", () => out.push());
  assert.equal(state, null);
  assert.deepEqual(out, []);
});

test("a read returns the stored document", async () => {
  const snapshot = { format: 1, triggers: ["a"] };
  const fake = host({ "superagent.state.get": () => ({ format: 1, state: snapshot }) });
  const { log } = logs();

  assert.deepEqual(await readSupervisorState(fake, "router-main", log), snapshot);
  assert.equal(fake.calls[0].method, "superagent.state.get");
  assert.deepEqual(fake.calls[0].params, { routerSession: "router-main" });
});

test("an empty row reads as null", async () => {
  const fake = host({ "superagent.state.get": () => ({ format: null, state: null }) });
  const { log } = logs();
  assert.equal(await readSupervisorState(fake, "router-main", log), null);
});

test("a read failure is null plus a warn, never a throw", async () => {
  const fake = host({
    "superagent.state.get": () => {
      throw new Error("no such table: superagent_state");
    },
  });
  const { out, log } = logs();

  assert.equal(await readSupervisorState(fake, "router-main", log), null);
  assert.equal(out.length, 1);
  assert.equal(out[0].level, "warn");
  assert.match(String(out[0].extra.error), /superagent_state/);
});

test("a write sends the document under the router session", async () => {
  const fake = host({ "superagent.state.put": () => ({ ok: true }) });
  const { log } = logs();
  const snapshot = { format: 1, workers: [] };

  assert.equal(await writeSupervisorState(fake, "router-main", snapshot, log), true);
  assert.deepEqual(fake.calls[0], {
    method: "superagent.state.put",
    params: { routerSession: "router-main", state: snapshot },
  });
});

test("a write failure is false and logged", async () => {
  const fake = host({
    "superagent.state.put": () => {
      throw new Error("snapshot is too large");
    },
  });
  const { out, log } = logs();

  assert.equal(await writeSupervisorState(fake, "router-main", { format: 1 }, log), false);
  assert.equal(out[0].level, "warn");
  assert.match(String(out[0].extra.error), /too large/);
});

test("nothing is written without a document or a host", async () => {
  const fake = host({});
  const { log } = logs();

  assert.equal(await writeSupervisorState(fake, "router-main", null, log), false);
  assert.equal(await writeSupervisorState(null, "router-main", { format: 1 }, log), false);
  assert.deepEqual(fake.calls, []);
});

test("clearing names the same router session", async () => {
  const fake = host({ "superagent.state.clear": () => ({ ok: true }) });
  const { log } = logs();

  assert.equal(await clearSupervisorState(fake, "router-main", log), true);
  assert.equal(fake.calls[0].method, "superagent.state.clear");
});
