/**
 * The AutoTest workbench's IPC seam — the guard, not the page.
 *
 * `workbench/navigate` is reachable from the renderer, so the only accepted
 * input is a root-relative path: anything else must leave the page where it is
 * instead of turning the channel into "load this URL". That check is one line
 * away from being "helpfully" relaxed while making the sidebar route the user
 * to a project, which is why it is pinned here, at the channel.
 *
 * The module is imported with Electron injected, so no Electron process runs.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

const {
  registerAutotestIpc,
  AUTOTEST_HOST_READ_METHODS,
  AUTOTEST_HOST_WRITE_METHODS,
  isAutotestHostMethod,
} = await import("../main/ipc/autotest-ipc.ts");

/** A registrar that keeps the handlers, so a test can call the channel. */
function fakeRegistrar() {
  const handlers = new Map();
  return {
    ipcMain: {},
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    handleWithEvent(channel, handler) {
      handlers.set(channel, handler);
    },
    assertMainWindowSender: () => undefined,
    channel(name) {
      const found = [...handlers.keys()].filter((key) => key.endsWith(`workbench/${name}`));
      assert.equal(found.length, 1, `exactly one ${name} channel`);
      return handlers.get(found[0]);
    },
    any(name) {
      assert.ok(handlers.has(name), `channel ${name} is registered`);
      return handlers.get(name);
    },
  };
}

function setup(options = {}) {
  const navigations = [];
  const view = {
    location: () => "/project/p1/pipeline",
    navigate: (path) => {
      navigations.push(path);
      return path;
    },
    applyTheme: () => undefined,
    currentUrl: () => null,
    lastBounds: () => null,
    show: () => undefined,
    hide: () => undefined,
    reload: () => undefined,
  };
  const service = {
    state: () => ({ status: "ready", port: 4000 }),
    ensureStarted: async () => undefined,
    restart: async () => undefined,
  };
  const registrar = fakeRegistrar();
  registerAutotestIpc({
    registrar,
    service,
    view,
    openWindow: () => undefined,
    getHost: () => options.host ?? null,
  });
  return {
    navigate: registrar.channel("navigate"),
    location: registrar.channel("location"),
    navigations,
    // Any channel by full name, not only `workbench/*`: the host read channel is
    // registered by the same module.
    channel: (name) => registrar.any(name),
  };
}

test("workbench/navigate refuses a path that is not root-relative", async () => {
  const { navigate, navigations } = setup();
  // A scheme, a relative path, and nothing at all: none of them is a route.
  for (const payload of [{ path: "https://evil.example/x" }, { path: "project/p1/cases" }, {}, null]) {
    const answer = await navigate(null, payload);
    // The page did not move, and the answer says where it still is.
    assert.equal(answer.path, "/project/p1/pipeline", JSON.stringify(payload));
  }
  assert.deepEqual(navigations, [], "the view was never asked to load anything");
});

test("workbench/navigate still passes a root-relative path through", async () => {
  const { navigate, navigations } = setup();
  const answer = await navigate(null, { path: "/project/p1/wiki" });
  assert.deepEqual(navigations, ["/project/p1/wiki"]);
  assert.equal(answer.path, "/project/p1/wiki");
});

test("workbench/location reports the page's own path", async () => {
  const { location } = setup();
  // The shell's menu is enabled from this answer, so it has to be the page's
  // route — not the root URL the view was created with.
  assert.deepEqual(await location(), { path: "/project/p1/pipeline" });
});

const AUTOTEST_CALL = "pi-desktop/autotest/call";

test("autotestCall forwards a listed read method to the host with its params", async () => {
  const calls = [];
  const { channel } = setup({
    host: {
      call: async (method, params) => {
        calls.push([method, params]);
        return { projects: [{ id: "proj_a" }] };
      },
    },
  });
  const answer = await channel(AUTOTEST_CALL)({ method: "autotest.projects.list", params: {} });
  assert.deepEqual(answer, { projects: [{ id: "proj_a" }] });
  for (const method of [
    "autotest.projects.caseStats",
    "autotest.cases.list",
    "autotest.scripts.list",
    "autotest.requirements.list",
    "autotest.runs.list",
    "autotest.executions.list",
    "autotest.cases.get",
    "autotest.cases.history",
    "autotest.bugs.list",
    "autotest.pending.list",
    "autotest.runs.get",
    "autotest.executions.get",
    "autotest.executions.cases",
    "autotest.executions.junit",
    "autotest.runs.reportContent",
  ]) {
    await channel(AUTOTEST_CALL)({ method, params: { projectId: "proj_a" } });
  }
  assert.deepEqual(calls, [
    ["autotest.projects.list", {}],
    ["autotest.projects.caseStats", { projectId: "proj_a" }],
    ["autotest.cases.list", { projectId: "proj_a" }],
    ["autotest.scripts.list", { projectId: "proj_a" }],
    ["autotest.requirements.list", { projectId: "proj_a" }],
    ["autotest.runs.list", { projectId: "proj_a" }],
    ["autotest.executions.list", { projectId: "proj_a" }],
    ["autotest.cases.get", { projectId: "proj_a" }],
    ["autotest.cases.history", { projectId: "proj_a" }],
    ["autotest.bugs.list", { projectId: "proj_a" }],
    ["autotest.pending.list", { projectId: "proj_a" }],
    ["autotest.runs.get", { projectId: "proj_a" }],
    ["autotest.executions.get", { projectId: "proj_a" }],
    ["autotest.executions.cases", { projectId: "proj_a" }],
    ["autotest.executions.junit", { projectId: "proj_a" }],
    ["autotest.runs.reportContent", { projectId: "proj_a" }],
  ]);
});

test("autotestCall refuses every method outside its keep-list", async () => {
  const calls = [];
  const { channel } = setup({ host: { call: async (method) => calls.push(method) } });
  // Unlisted writes stay refused exactly like unlisted reads: D2 listed the
  // project, requirement, case and script writes, so the examples are the next
  // ones in line (execution, knowledge document writes).
  for (const method of [
    "autotest.ensureStorage",
    "autotest.plans.delete",
    "autotest.executions.explode",
    "autotest.scripts.delete",
    "autotest.repo.commitPush",
    "autotest.workflow.deleteEverything",
    "tools.execute",
    "knowledge.recipe.contract",
    "",
  ]) {
    await assert.rejects(
      () => channel(AUTOTEST_CALL)({ method, params: {} }),
      /host method refused/,
      method,
    );
  }
  assert.deepEqual(calls, [], "nothing reached the host");
});

test("the read and write keep-lists are disjoint and a read grant is never a write grant", () => {
  for (const method of AUTOTEST_HOST_READ_METHODS) {
    assert.ok(!AUTOTEST_HOST_WRITE_METHODS.has(method), `${method} is on both lists`);
  }
  for (const method of AUTOTEST_HOST_WRITE_METHODS) {
    assert.ok(!AUTOTEST_HOST_READ_METHODS.has(method), `${method} is on both lists`);
  }
  assert.ok(isAutotestHostMethod("autotest.projects.list"));
  assert.ok(isAutotestHostMethod("autotest.projects.update"));
  assert.ok(!isAutotestHostMethod("autotest.plans.delete"), "an unlisted write is still refused");
});

test("autotestCall forwards every write keep-list method with its params", async () => {
  const calls = [];
  const { channel } = setup({
    host: {
      call: async (method, params) => {
        calls.push([method, params]);
        return { ok: true };
      },
    },
  });
  for (const method of AUTOTEST_HOST_WRITE_METHODS) {
    await channel(AUTOTEST_CALL)({ method, params: { projectId: "proj_a" } });
  }
  assert.deepEqual(
    calls,
    [...AUTOTEST_HOST_WRITE_METHODS].map((method) => [method, { projectId: "proj_a" }]),
  );
});

test("autotestCall says the host is unavailable instead of throwing inside it", async () => {
  const { channel } = setup();
  await assert.rejects(
    () => channel(AUTOTEST_CALL)({ method: "autotest.projects.list" }),
    /host unavailable/,
  );
});
