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

const { registerAutotestIpc } = await import("../main/ipc/autotest-ipc.ts");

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
  };
}

function setup() {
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
  registerAutotestIpc({ registrar, service, view, openWindow: () => undefined });
  return { navigate: registrar.channel("navigate"), location: registrar.channel("location"), navigations };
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
