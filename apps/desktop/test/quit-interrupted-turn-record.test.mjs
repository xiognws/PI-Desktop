/**
 * Quit-time interrupted settlement.
 *
 * The kernel writes its own terminal boundary for a turn it stops — a user
 * stop included — but a quit can kill it mid-step. Main must close whatever is
 * left running as `interrupted` / `INTERRUPTED_TURN` before the host is
 * disposed, so the next launch's session list says the turn never answered
 * instead of showing idle history or a completion that never came. Only turns
 * the abort wait did not close are settled this way.
 */
import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

// Only Electron is replaced; shutdown.ts runs its production code.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { url: "test:electron", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "test:electron") return {
      format: "module", shortCircuit: true,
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
const { resetConfirmedQuitForTests } = await import(
  "../electron/main/bootstrap/confirmed-quit.ts"
);

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a quit settles leftover running turns as interrupted, leaving aborted ones alone", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => { app.removeAllListeners(); resetConfirmedQuitForTests(); });

  const activeTurns = new Map([
    ["session-closed", "turn-closed"],
    ["session-stuck", "turn-stuck"],
  ]);
  const endTurnCalls = [];
  const warnings = [];
  const state = {
    shutdownComplete: false, shutdownPromise: null, quitting: false,
    quitConfirmed: false, closeBehavior: "tray", tray: null,
    pluginLauncherAccelerator: null, toggleWindowAccelerator: null,
  };
  const dispose = () => undefined;
  const host = {
    async call(method, params, timeoutMs) {
      endTurnCalls.push({ method, params, timeoutMs });
      return { ok: true };
    },
    async dispose() {},
  };
  const sidecar = {
    async call(method, params) {
      assert.equal(method, "agent.abort");
      // The kernel answers one abort in time with its own terminal boundary;
      // the other turn is still running when the budget runs out.
      if (params.sessionId === "session-closed") activeTurns.delete("session-closed");
      return { ok: true };
    },
    async dispose() {},
  };
  registerShutdownHandlers({
    hasSingleInstanceLock: true, state,
    getHost: () => host, getSidecar: () => sidecar, getMcpControl: () => null,
    activeTurns,
    startupResume: { stop() {} },
    persistenceOutbox: { flush: async () => {}, size: () => 0 },
    inflightCheckpointer: { flushAll: async () => {}, dispose },
    flushEventPersistence: async () => {},
    pluginPanels: { closeAll: async () => {} },
    plugins: { disposeAll: async () => {} }, userMcp: { disposeAll: dispose },
    browserHost: { dispose }, pluginViews: { dispose: async () => {} },
    updater: { dispose, isInstallingUpdate: () => false },
    logger: { app: (_area, level, event) => { if (level === "warn") warnings.push(event); } },
    confirmQuitDialog: async () => true,
    disposePowerSaveBlockers: dispose,
  });

  app.quit();
  await settle();
  await state.shutdownPromise;

  assert.equal(endTurnCalls.length, 1, "only the turn the abort did not close is settled");
  assert.equal(endTurnCalls[0].method, "session.endTurn");
  assert.equal(endTurnCalls[0].params.turnId, "turn-stuck");
  assert.equal(endTurnCalls[0].params.status, "interrupted");
  assert.equal(endTurnCalls[0].params.errorCode, "INTERRUPTED_TURN");
  assert.ok(endTurnCalls[0].timeoutMs > 0, "the record call is bounded");
  assert.equal(activeTurns.size, 0, "a settled leftover no longer counts as running");
  assert.ok(
    !warnings.includes("quit before streaming replies settled"),
    "nothing is left for the unfinished-turn warning",
  );
});

test("a failed interrupted record still lets the quit finish", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => { app.removeAllListeners(); resetConfirmedQuitForTests(); });

  const activeTurns = new Map([["session-stuck", "turn-stuck"]]);
  const warnings = [];
  const state = {
    shutdownComplete: false, shutdownPromise: null, quitting: false,
    quitConfirmed: false, closeBehavior: "tray", tray: null,
    pluginLauncherAccelerator: null, toggleWindowAccelerator: null,
  };
  const dispose = () => undefined;
  const host = {
    async call() { throw new Error("host is gone"); },
    async dispose() {},
  };
  registerShutdownHandlers({
    hasSingleInstanceLock: true, state,
    getHost: () => host,
    getSidecar: () => ({ async call() { return { ok: true }; }, async dispose() {} }),
    getMcpControl: () => null,
    activeTurns,
    startupResume: { stop() {} },
    persistenceOutbox: { flush: async () => {}, size: () => 0 },
    inflightCheckpointer: { flushAll: async () => {}, dispose },
    flushEventPersistence: async () => {},
    pluginPanels: { closeAll: async () => {} },
    plugins: { disposeAll: async () => {} }, userMcp: { disposeAll: dispose },
    browserHost: { dispose }, pluginViews: { dispose: async () => {} },
    updater: { dispose, isInstallingUpdate: () => false },
    logger: { app: (_area, level, event) => { if (level === "warn") warnings.push(event); } },
    confirmQuitDialog: async () => true,
    disposePowerSaveBlockers: dispose,
  });

  app.quit();
  await settle();
  await state.shutdownPromise;

  assert.ok(
    warnings.includes("quit: could not record an interrupted turn"),
    "the failed record is visible in the quit log",
  );
  assert.equal(state.shutdownComplete, true, "the quit still completes");
});
