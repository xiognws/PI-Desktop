import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createCatalogSlice } = await import("../src/stores/slices/catalog-slice.ts");
const { createCatalogRuntime } = await import("../src/stores/runtime/catalog-runtime.ts");
const { api } = await import("../src/lib/api.ts");

test("provider refresh retains the active remote identity when its host temporarily disappears", async t => {
  const remote = { id: "remote:fixture", source: "remote", projectPath: "/unsafe-remote-path", remoteProjectId: "project", capabilities: { canPrompt: true, canStop: true } };
  let state = { activeSessionId: remote.id, sessions: [remote], sessionMeta: {}, providerModels: {} };
  const slice = createCatalogSlice({ catalogRuntime: createCatalogRuntime(), get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; }, decorateSessions: sessions => sessions });
  t.mock.method(api, "listProviders", async () => ({ providers: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: [] }));
  t.mock.method(api, "getSettings", async () => ({}));
  t.mock.method(api, "getOnboarding", async () => ({}));
  await slice.refreshProviders();
  assert.equal(state.sessions[0]?.id, remote.id);
  assert.equal(state.sessions[0]?.source, "remote");
  assert.equal(state.sessions[0]?.projectPath, undefined);
  assert.equal(state.sessions[0]?.remoteProjectId, "project");
});

test("an authoritative returned remote summary replaces the retained one", async t => {
  const before = { id: "remote:fixture", source: "remote", capabilities: { canStop: true } };
  const after = { ...before, title: "current", projectPath: "/remote", capabilities: { canStop: false } };
  let state = { activeSessionId: before.id, sessions: [before], sessionMeta: {} };
  const slice = createCatalogSlice({ catalogRuntime: createCatalogRuntime(), get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; }, decorateSessions: sessions => sessions });
  t.mock.method(api, "listProviders", async () => ({ providers: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: [after] }));
  t.mock.method(api, "getSettings", async () => ({}));
  t.mock.method(api, "getOnboarding", async () => ({}));
  await slice.refreshProviders();
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].title, "current");
  assert.equal(state.sessions[0].capabilities.canStop, false);
  assert.equal(state.sessions[0].projectPath, undefined);
});

test("refreshProviderList swaps the provider rows without resetting other caches", async t => {
  let state = { providers: [], providerModels: { keep: ["cached"] }, liveContextWindows: { keep: {} } };
  const slice = createCatalogSlice({ catalogRuntime: createCatalogRuntime(), get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; }, decorateSessions: sessions => sessions });
  t.mock.method(api, "listProviders", async () => ({ providers: [{ id: "row-1", enabled: false }] }));

  await slice.refreshProviderList();

  assert.deepEqual(state.providers, [{ id: "row-1", enabled: false }]);
  assert.deepEqual(state.providerModels, { keep: ["cached"] });
  assert.deepEqual(state.liveContextWindows, { keep: {} });
});

test("a slower refreshProviderList cannot overwrite a newer answer", async t => {
  let state = { providers: [] };
  const slice = createCatalogSlice({ catalogRuntime: createCatalogRuntime(), get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; }, decorateSessions: sessions => sessions });
  let releaseFirst;
  let calls = 0;
  t.mock.method(api, "listProviders", () => {
    calls += 1;
    if (calls === 1) return new Promise((resolve) => { releaseFirst = resolve; });
    return Promise.resolve({ providers: [{ id: "new" }] });
  });

  const first = slice.refreshProviderList();
  const second = slice.refreshProviderList();
  releaseFirst({ providers: [{ id: "old" }] });
  await Promise.all([first, second]);

  assert.equal(calls, 2);
  assert.deepEqual(state.providers, [{ id: "new" }]);
});
