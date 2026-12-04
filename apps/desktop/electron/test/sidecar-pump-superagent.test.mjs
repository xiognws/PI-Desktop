/**
 * Contract for the Electron-side glue that turns the super-agent facade
 * (`pumpSuperAgent`, `configureSuperAgent`, `submitSuperAgentTrigger`) into
 * RPC calls on the sidecar child process.
 *
 * Pinned here:
 *   - `pumpSuperAgent` forwards the method name `superagent.pump` and params
 *     (including `sessionId`) to the sidecar.
 *   - `pumpSuperAgent` attaches the `localModel` spec when `resourcesPath` is
 *     set, and omits the key entirely when it is empty (the kernel reads an
 *     absent spec as "no local model").
 *   - `pumpSuperAgent` rejects with the `hostUnavailable()` error when the
 *     sidecar is not running.
 *   - `configureSuperAgent` forwards `sessionId` merged with params as
 *     `superagent.configure`.
 *   - `submitSuperAgentTrigger` wraps the trigger under the `trigger` key as
 *     `superagent.trigger`.
 *
 * Uses the repo's `ts-import-hooks.mjs` resolve hook to import the real
 * `sidecar.ts` directly (no bundling, nothing written to disk). The
 * `electron` dependency is intercepted via a scoped `registerHooks` call that
 * returns a synthetic ESM module, so no `Module._load` monkey-patch leaks into
 * other tests running in the same `node --test` process pool.
 *
 * Run with:
 *   node --test --test-timeout=20000 electron/test/sidecar-pump-superagent.test.mjs
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { register, registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// ── Electron stub via module hooks ──────────────────────────────────────────
// `sidecar.ts` reaches `electron` through `agent-sidecar.ts` → `browser-view.ts`.
// A CJS `Module._load` stub is not sufficient here because `browser-view.ts`
// uses ESM named imports (`import { BrowserWindow } from "electron"`), which
// require the module system to recognise the export names.  `registerHooks`
// with a synthetic `module`-format source lets us provide those named exports
// without writing a temp file.
const ELECTRON_EXPORTS = [
  "app", "BrowserWindow", "BrowserView", "shell", "ipcMain", "net", "session",
  "Menu", "MenuItem", "nativeTheme", "globalShortcut", "Tray", "dialog",
  "clipboard", "systemPreferences", "screen", "nativeImage", "protocol",
  "powerMonitor", "Notification", "contextBridge", "ipcRenderer",
  "WebContentsView", "View", "webContents", "nativeDialog", "safeStorage",
  "currentWindow", "appWindow",
];

const electronStubSource =
  ELECTRON_EXPORTS
    .map((n) => `export const ${n} = globalThis.__electronStub_${n};`)
    .join(" ") + "\n";

for (const name of ELECTRON_EXPORTS) {
  globalThis[`__electronStub_${name}`] = new Proxy(function () {}, {
    get(_t, p) {
      if (p === Symbol.hasInstance) return () => false;
      if (p === "then") return undefined;
      if (p in Object.prototype) return Object.prototype[p];
      return () => {};
    },
    construct() { return {}; },
    apply() { return undefined; },
  });
}
globalThis.__electronStub_app = {
  getPath: () => "C:/fake-test",
  whenReady: () => Promise.resolve(),
  on: () => {},
  once: () => {},
  isReady: true,
  isPackaged: false,
  name: "pi-desktop-test",
  version: "0.0.0-test",
  quit: () => {},
  exit: () => {},
  getLocale: () => "en-US",
};

const unhookElectron = registerHooks({
  resolve(specifier, _ctx, next) {
    if (specifier === "electron" || specifier.startsWith("electron/")) {
      return { url: "electron-stub:pi-desktop-test", shortCircuit: true };
    }
    return next(specifier, _ctx);
  },
  load(url, _ctx, next) {
    if (url === "electron-stub:pi-desktop-test") {
      return { format: "module", source: electronStubSource, shortCircuit: true };
    }
    return next(url, _ctx);
  },
});

// ── TS import hook (repo convention) ────────────────────────────────────────
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

// ── Import the real production modules (no bundling, no temp files) ─────────
const { createSidecarRuntime } = await import(
  new URL("../main/runtime/sidecar.ts", import.meta.url).href
);
const { localModelSpec, LOCAL_MODEL_ID } = await import(
  new URL("../main/local-model-spec.ts", import.meta.url).href
);
const { hostUnavailable, HOST_UNAVAILABLE } = await import(
  new URL("../main/ipc/host-unavailable.ts", import.meta.url).href
);

// ── Cleanup: unregister hooks so they don't leak into sibling tests ────────
after(() => {
  unhookElectron.deregister();
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeDeps({ resourcesPath = "", sidecar } = {}) {
  const calls = [];
  const runtimeState = {
    host: null,
    sidecar: sidecar === null
      ? null
      : sidecar ?? {
          runtime: "node",
          call: async (method, params) => {
            calls.push({ method, params });
            return {};
          },
          onNotification: () => {},
          onExit: () => {},
        },
    agentHostBridge: null,
  };

  const deps = {
    runtimeState,
    steeringReplies: new Set(),
    logger: { app: () => {}, child: () => ({ app: () => {} }), flushChild: () => {} },
    sendToRenderer: () => {},
    persistAgentEvent: () => undefined,
    activeTurns: new Map(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    inflightCheckpointer: { flush: async () => {}, settle: () => {} },
    finishTurn: () => {},
    finishApprovedExecution: async () => {},
    superviseRestart: async () => {},
    isStaleTerminalEvent: () => false,
    isQuitting: () => false,
    dataDir: "/tmp/pi-test",
    agentExtensions: {
      setSessionHost: () => {},
      agentTransport: () => ({}),
      describe: () => ({}),
      emitHook: () => ({}),
      executeExtensionTool: () => ({}),
      publishCommands: () => {},
      publishDiagnostics: () => {},
      requestUi: () => {},
    },
    vendorOAuth: { resolveAuth: async () => ({}), bindingFor: async () => null },
    listRuntimeProviders: async () => [],
    modelsDevCatalog: {
      ensureLoaded: async () => {},
      configureAccount: () => {},
      findModelOfType: async () => null,
    },
    effectiveSubagentModelConfig: () => ({
      modelConfig: null,
      capabilities: { supportsReasoning: false, supportedThinkingLevels: [] },
    }),
    browserHost: {
      getFileRoots: async () => [],
      previewFile: async () => ({ ok: true }),
      openTab: async () => {},
    },
    plugins: {
      broadcastEvent: () => {},
      getAgentExtensions: () => [],
      loadSkillBody: () => null,
      getSkills: () => [],
      loadFromPath: async () => ({}),
      watchDevPlugin: () => {},
      drainToasts: () => [],
    },
    sessionProjects: new Map(),
    loadUserSkillBody: async () => null,
    activeUserSkills: async () => [],
    disabledBuiltinSkills: async () => [],
    pluginActiveInProject: () => false,
    currentNetworkProxy: () => null,
    resourcesPath,
  };

  return { deps, calls, runtimeState };
}

// ── 1. pumpSuperAgent forwards the method name and params ───────────────────

test("pumpSuperAgent forwards method 'superagent.pump' and params to the sidecar", async () => {
  const { deps, calls } = makeDeps({ resourcesPath: "" });
  const runtime = createSidecarRuntime(deps);

  await runtime.pumpSuperAgent({ sessionId: "router-main" });

  assert.equal(calls.length, 1, "exactly one sidecar call");
  assert.equal(calls[0].method, "superagent.pump");
  assert.equal(calls[0].params.sessionId, "router-main");
});

// ── 2. pumpSuperAgent attaches the localModel spec when resourcesPath is set ──

test("pumpSuperAgent attaches localModel spec when resourcesPath is non-empty", async () => {
  const resourcesPath = "C:/fake/resources";
  const { deps, calls } = makeDeps({ resourcesPath });
  const runtime = createSidecarRuntime(deps);

  await runtime.pumpSuperAgent({ sessionId: "router-main" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "superagent.pump");

  const expected = localModelSpec(resourcesPath);
  assert.ok(expected, "localModelSpec should return a spec for a non-empty path");
  assert.ok("localModel" in calls[0].params, "params must contain localModel");
  assert.deepEqual(calls[0].params.localModel, expected);
  assert.equal(calls[0].params.localModel.model, LOCAL_MODEL_ID);
  assert.equal(calls[0].params.localModel.model, "qwen3-1.7b");
  assert.equal(calls[0].params.localModel.resourcesRoot, resourcesPath);
  // `from_spec()` only builds the local provider when kind/apiStyle is "local".
  assert.equal(calls[0].params.localModel.kind, "local");
});

// ── 3. pumpSuperAgent omits localModel when resourcesPath is empty ──────────

test("pumpSuperAgent omits localModel key when resourcesPath is empty", async () => {
  const { deps, calls } = makeDeps({ resourcesPath: "" });
  const runtime = createSidecarRuntime(deps);

  await runtime.pumpSuperAgent({ sessionId: "router-main" });

  assert.equal(calls.length, 1);
  // The key must be ABSENT, not present-with-undefined: the kernel treats an
  // absent spec as "no local model" and keeps its rule path.
  assert.equal("localModel" in calls[0].params, false, "localModel key must be absent");
});

// ── 4. pumpSuperAgent rejects when sidecar is null ──────────────────────────

test("pumpSuperAgent rejects with hostUnavailable error when sidecar is not running", async () => {
  const { deps, runtimeState } = makeDeps({ resourcesPath: "", sidecar: null });
  runtimeState.sidecar = null;
  const runtime = createSidecarRuntime(deps);

  await assert.rejects(
    () => runtime.pumpSuperAgent({ sessionId: "router-main" }),
    (error) => {
      assert.ok(error instanceof Error, "rejection must be an Error");
      assert.equal(error.message, hostUnavailable().message);
      assert.equal(error.message, HOST_UNAVAILABLE);
      return true;
    },
  );
});

// ── 6b. warmupSuperAgent forwards method and localModel with kind "local" ────

test("warmupSuperAgent forwards 'superagent.warmup' with localModel.kind='local'", async () => {
  const resourcesPath = "C:/fake/resources";
  const { deps, calls } = makeDeps({ resourcesPath });
  const runtime = createSidecarRuntime(deps);

  await runtime.warmupSuperAgent({});

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "superagent.warmup");
  const expected = localModelSpec(resourcesPath);
  assert.ok(expected, "localModelSpec should return a spec for a non-empty path");
  assert.deepEqual(calls[0].params.localModel, expected);
  // `from_spec()` only builds the local provider when kind is "local"; removing
  // the spread in warmupSuperAgent must make this assertion fail.
  assert.equal(calls[0].params.localModel.kind, "local");
});

test("warmupSuperAgent is harmless when the sidecar is not running", async () => {
  const { deps, runtimeState } = makeDeps({ resourcesPath: "C:/fake/resources" });
  runtimeState.sidecar = null;
  const runtime = createSidecarRuntime(deps);

  const result = await runtime.warmupSuperAgent({});
  assert.equal(result, undefined);
});

// ── 6. configureSuperAgent forwards sessionId merged with params ────────────

test("configureSuperAgent forwards sessionId merged with params as superagent.configure", async () => {
  const { deps, calls } = makeDeps({ resourcesPath: "" });
  const runtime = createSidecarRuntime(deps);

  await runtime.configureSuperAgent("router-main", { extra: 1 });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "superagent.configure");
  assert.equal(calls[0].params.sessionId, "router-main");
  assert.equal(calls[0].params.extra, 1);
});

// ── 6. submitSuperAgentTrigger wraps the trigger under the trigger key ──────

test("submitSuperAgentTrigger wraps the trigger under the 'trigger' key", async () => {
  const { deps, calls } = makeDeps({ resourcesPath: "" });
  const runtime = createSidecarRuntime(deps);

  await runtime.submitSuperAgentTrigger({ source: "chat" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "superagent.trigger");
  assert.deepEqual(calls[0].params, { trigger: { source: "chat" } });
});
