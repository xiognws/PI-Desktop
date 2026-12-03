/**
 * A quit must not leave a running turn without a record.
 *
 * The kernel writes its own boundary when a turn ends, but a quit kills it with
 * the turn mid-step: the ledger kept a `turn-start` and nothing after it, and a
 * resumed session could only read "something was running, nothing says how it
 * ended". Main outlives the abort, so main writes that sentence.
 *
 * These drive the production quit handler with only Electron and the host RPC
 * replaced, the same way `confirmed-quit-teardown.test.mjs` does.
 */
import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { url: "test:electron", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "test:electron")
      return {
        format: "module",
        shortCircuit: true,
        source: `import { EventEmitter } from "node:events";
        export const app = new EventEmitter();
        app.quit = () => { app.emit("before-quit", { preventDefault() {} }); };
        export const globalShortcut = { unregister() {} };`,
      };
    return next(url, context);
  },
});
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { app } = await import("electron");
const { registerShutdownHandlers } = await import("../electron/main/bootstrap/shutdown.ts");
const { resetConfirmedQuitForTests } = await import("../electron/main/bootstrap/confirmed-quit.ts");

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Run one committed quit with the given running turns and host answers. */
async function quitWith({ activeTurns, ledgerFor }) {
  const state = {
    shutdownComplete: false,
    shutdownPromise: null,
    quitting: false,
    quitConfirmed: false,
    closeBehavior: "tray",
    tray: null,
    pluginLauncherAccelerator: null,
    toggleWindowAccelerator: null,
  };
  const dispose = () => undefined;
  const hostCalls = [];
  const warnings = [];
  const host = {
    async dispose() {},
    async call(method, params) {
      hostCalls.push({ method, params });
      if (method === "session.ledger.list") {
        return { entries: ledgerFor(params.sessionId) };
      }
      return {};
    },
  };
  const sidecar = {
    async call(method, params) {
      // The real sidecar aborts the turn, which settles it and drains the map.
      if (method === "agent.abort") activeTurns.delete(params.sessionId);
      return {};
    },
    async dispose() {},
  };
  registerShutdownHandlers({
    hasSingleInstanceLock: true,
    state,
    getHost: () => host,
    getSidecar: () => sidecar,
    getMcpControl: () => null,
    activeTurns,
    persistenceOutbox: { flush: async () => {}, size: () => 0 },
    inflightCheckpointer: { flushAll: async () => {}, dispose },
    flushEventPersistence: async () => {},
    flushSmartRouting: () => {},
    pluginPanels: { closeAll: async () => {} },
    plugins: { disposeAll: async () => {} },
    userMcp: { disposeAll: dispose },
    browserHost: { dispose },
    pluginViews: { dispose: async () => {} },
    updater: { dispose, isInstallingUpdate: () => false },
    logger: {
      app: (_area, level, event) => {
        if (level === "warn") warnings.push(event);
      },
    },
    confirmQuitDialog: async () => true,
    disposePowerSaveBlockers: dispose,
  });
  app.quit();
  await settle();
  await state.shutdownPromise;
  return { hostCalls, warnings };
}

test("a quit leaves a pause record for every turn it interrupted", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => {
    app.removeAllListeners();
    resetConfirmedQuitForTests();
  });

  const activeTurns = new Map([
    ["session-1", "turn-1"],
    ["session-2", "turn-2"],
  ]);
  const { hostCalls, warnings } = await quitWith({
    activeTurns,
    ledgerFor: () => [],
  });

  const appends = hostCalls.filter((call) => call.method === "session.ledger.append");
  assert.equal(appends.length, 2, "one record per interrupted turn");
  assert.deepEqual(
    appends.map((call) => [call.params.sessionId, call.params.turnId, call.params.kind]),
    [
      ["session-1", "turn-1", "pause"],
      ["session-2", "turn-2", "pause"],
    ],
  );
  assert.match(appends[0].params.text, /client was closed/i);
  // Describing the turn is not enough: the session list reads a settled turn, so
  // each interrupted turn is also closed as `interrupted` — that status is what
  // shows "this never answered" instead of a green check.
  const settles = hostCalls.filter((call) => call.method === "session.endTurn");
  assert.deepEqual(
    settles.map((call) => [call.params.turnId, call.params.status, call.params.errorCode]),
    [
      ["turn-1", "interrupted", "INTERRUPTED_TURN"],
      ["turn-2", "interrupted", "INTERRUPTED_TURN"],
    ],
  );
  assert.deepEqual(warnings, []);
});

test("a turn the kernel already closed is not recorded twice", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => {
    app.removeAllListeners();
    resetConfirmedQuitForTests();
  });

  const activeTurns = new Map([
    ["session-1", "turn-1"],
    ["session-2", "turn-2"],
  ]);
  const { hostCalls } = await quitWith({
    activeTurns,
    ledgerFor: (sessionId) =>
      sessionId === "session-1" ? [{ turnId: "turn-1", kind: "turn" }] : [],
  });

  const appends = hostCalls.filter((call) => call.method === "session.ledger.append");
  assert.equal(appends.length, 1, "the kernel's own boundary stands");
  assert.equal(appends[0].params.turnId, "turn-2");
});

test("a host that refuses the write does not fail the quit", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => {
    app.removeAllListeners();
    resetConfirmedQuitForTests();
  });

  const activeTurns = new Map([["session-1", "turn-1"]]);
  const state = {
    shutdownComplete: false,
    shutdownPromise: null,
    quitting: false,
    quitConfirmed: false,
    closeBehavior: "tray",
    tray: null,
    pluginLauncherAccelerator: null,
    toggleWindowAccelerator: null,
  };
  const dispose = () => undefined;
  const warnings = [];
  registerShutdownHandlers({
    hasSingleInstanceLock: true,
    state,
    getHost: () => ({
      async dispose() {},
      async call(method) {
        if (method === "session.ledger.list") throw new Error("host went away");
        return {};
      },
    }),
    getSidecar: () => ({
      async call(method, params) {
        if (method === "agent.abort") activeTurns.delete(params.sessionId);
        return {};
      },
      async dispose() {},
    }),
    getMcpControl: () => null,
    activeTurns,
    persistenceOutbox: { flush: async () => {}, size: () => 0 },
    inflightCheckpointer: { flushAll: async () => {}, dispose },
    flushEventPersistence: async () => {},
    flushSmartRouting: () => {},
    pluginPanels: { closeAll: async () => {} },
    plugins: { disposeAll: async () => {} },
    userMcp: { disposeAll: dispose },
    browserHost: { dispose },
    pluginViews: { dispose: async () => {} },
    updater: { dispose, isInstallingUpdate: () => false },
    logger: {
      app: (_area, level, event) => {
        if (level === "warn") warnings.push(event);
      },
    },
    confirmQuitDialog: async () => true,
    disposePowerSaveBlockers: dispose,
  });

  app.quit();
  await settle();
  await state.shutdownPromise;

  assert.equal(state.shutdownComplete, true, "the quit completed anyway");
  assert.ok(
    warnings.includes("quit: could not record an interrupted turn"),
    `expected the failure to be reported, got ${JSON.stringify(warnings)}`,
  );
});
