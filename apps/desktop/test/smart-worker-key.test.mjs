/**
 * The pair's worker half must become a delegation key.
 *
 * Why this is worth a test: `delegationDefaultModel` is the only thing that opens
 * the orchestrating half's delegation gate. When the key silently fails to
 * resolve, nothing errors — the turn still runs, on the strong half, doing every
 * step itself, and the pair looks like it is working while it is not. Each refusal
 * below is a way that used to go unnoticed.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  bindingMatches,
  delegationKeyFor,
  ensureWorkerKey,
  providerRowListsModel,
} from "../electron/main/runtime/smart-worker-key.ts";

const PAIR = { providerId: "p-workbuddy", modelId: "hy4flash-free" };

const ROW = {
  id: "p-workbuddy",
  name: "WorkBuddy",
  vendorKey: "workbuddy",
  enabled: true,
  authKind: "api_key",
  headers: {},
};

function deps(overrides = {}) {
  const calls = { secret: [], built: [] };
  const base = {
    rows: [ROW],
    known: {},
    getSecret: async (id) => {
      calls.secret.push(id);
      return "sk-local";
    },
    buildBinding: (row, modelId, apiKey) => {
      calls.built.push({ rowId: row.id, modelId, apiKey });
      return { id: row.id, modelId, apiKey, name: row.name };
    },
  };
  return { deps: { ...base, ...overrides }, calls };
}

test("a pair nobody listed in the catalog is registered under the kernel's key shape", async () => {
  const { deps: d, calls } = deps();
  const result = await ensureWorkerKey(PAIR, d);
  assert.equal(result.ok, true);
  assert.equal(result.reason, "registered");
  // `vendorKey/modelId` — the shape the prompt advertises and `Task.model` names.
  assert.equal(result.key, "workbuddy/hy4flash-free");
  assert.equal(result.entry.modelId, "hy4flash-free");
  assert.equal(result.entry.apiKey, "sk-local");
  assert.deepEqual(calls.secret, [ROW.id]);
});

test("a key that is already there is left alone and costs no secret lookup", async () => {
  const { deps: d, calls } = deps({
    known: { "workbuddy/hy4flash-free": { id: ROW.id, modelId: PAIR.modelId } },
  });
  const result = await ensureWorkerKey(PAIR, d);
  assert.equal(result.ok, true);
  assert.equal(result.reason, "already-a-key");
  assert.equal(result.key, "workbuddy/hy4flash-free");
  assert.equal(result.entry, undefined);
  assert.deepEqual(calls.secret, []);
  assert.deepEqual(calls.built, []);
});

test("a provider row this launch does not have is named, not guessed", async () => {
  const { deps: d } = deps({ rows: [] });
  const result = await ensureWorkerKey(PAIR, d);
  assert.deepEqual(result, { ok: false, reason: "no-provider-row" });
});

test("a key another provider row already owns is never overwritten", async () => {
  // Two rows can serve the same model. Overwriting would let the pair sign with a
  // credential the user never pointed at it.
  const { deps: d, calls } = deps({
    known: { "workbuddy/hy4flash-free": { id: "p-other", modelId: PAIR.modelId } },
  });
  const result = await ensureWorkerKey(PAIR, d);
  assert.deepEqual(result, { ok: false, reason: "key-owned-by-another-row" });
  assert.deepEqual(calls.built, []);
});

test("a switched-off provider row does not become a delegation target", async () => {
  const { deps: d } = deps({ rows: [{ ...ROW, enabled: false }] });
  const result = await ensureWorkerKey(PAIR, d);
  assert.deepEqual(result, { ok: false, reason: "provider-disabled" });
});

test("a model the provider row does not list is refused, matching the router", async () => {
  const { deps: d, calls } = deps({
    rows: [{ ...ROW, models: [{ id: "other-model" }] }],
  });
  const result = await ensureWorkerKey(PAIR, d);
  assert.deepEqual(result, { ok: false, reason: "model-not-listed" });
  assert.deepEqual(calls.built, []);
});

test("a row that discovers its models at runtime still registers the worker key", async () => {
  const { deps: d } = deps({ rows: [{ ...ROW, models: [] }] });
  const result = await ensureWorkerKey(PAIR, d);
  assert.equal(result.ok, true);
  assert.equal(result.key, "workbuddy/hy4flash-free");
});

test("a default model listed on the row counts even when the static list omits it", async () => {
  const { deps: d } = deps({
    rows: [{ ...ROW, defaultModelId: PAIR.modelId, models: [{ id: "other-model" }] }],
  });
  const result = await ensureWorkerKey(PAIR, d);
  assert.equal(result.ok, true);
});

test("the listing rule treats an empty list as runtime discovery", () => {
  assert.equal(providerRowListsModel({}, "m1"), true);
  assert.equal(providerRowListsModel({ models: [] }, "m1"), true);
  assert.equal(providerRowListsModel({ models: [{ id: "m1" }] }, "m1"), true);
  assert.equal(providerRowListsModel({ models: [{ id: "m2" }] }, "m1"), false);
  assert.equal(providerRowListsModel({ models: [{ id: "m2" }], defaultModelId: "m1" }, "m1"), true);
});

test("a missing secret refuses instead of shipping a binding that cannot authenticate", async () => {
  const { deps: d, calls } = deps({ getSecret: async () => "" });
  const result = await ensureWorkerKey(PAIR, d);
  assert.deepEqual(result, { ok: false, reason: "no-secret" });
  assert.deepEqual(calls.built, []);
});

test("a secret lookup that throws is a refusal, not a crashed launch", async () => {
  const { deps: d } = deps({
    getSecret: async () => {
      throw new Error("keychain locked");
    },
  });
  const result = await ensureWorkerKey(PAIR, d);
  assert.deepEqual(result, { ok: false, reason: "no-secret" });
});

test("a vendor account is bound without reading a stored secret", async () => {
  const { deps: d, calls } = deps({
    rows: [{ ...ROW, authKind: "oauth" }],
    getSecret: async () => {
      throw new Error("a vendor account must not read the secret store");
    },
  });
  const result = await ensureWorkerKey(PAIR, d);
  assert.equal(result.ok, true);
  assert.deepEqual(calls.secret, []);
  assert.deepEqual(calls.built, [{ rowId: ROW.id, modelId: PAIR.modelId, apiKey: "" }]);
});

test("a row with no vendor key falls back to its name, then to its id", () => {
  assert.equal(delegationKeyFor({ id: "p1", name: "WorkBuddy" }, "m1"), "WorkBuddy/m1");
  assert.equal(delegationKeyFor({ id: "p1" }, "m1"), "p1/m1");
  assert.equal(delegationKeyFor({ id: "p1", name: "W", vendorKey: "wb" }, "m1"), "wb/m1");
});

test("an entry for the same model on a different row is not the same binding", () => {
  assert.equal(bindingMatches({ id: "p1", modelId: "m1" }, { id: "p1" }, "m1"), true);
  assert.equal(bindingMatches({ id: "p2", modelId: "m1" }, { id: "p1" }, "m1"), false);
  assert.equal(bindingMatches({ id: "p1", modelId: "m2" }, { id: "p1" }, "m1"), false);
  assert.equal(bindingMatches(undefined, { id: "p1" }, "m1"), false);
});
