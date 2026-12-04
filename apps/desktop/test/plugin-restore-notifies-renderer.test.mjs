import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function loadLifecycle(imports) {
  const source = readFileSync(
    new URL("../electron/main/runtime/lifecycle.ts", import.meta.url),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "lifecycle.ts",
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (specifier) => {
      assert.ok(Object.hasOwn(imports, specifier), `unmocked dependency: ${specifier}`);
      return imports[specifier];
    },
    module.exports,
    module,
  );
  return module.exports.createRuntimeLifecycle;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("startup plugin restore notifies the renderer after every enabled plugin loads", async () => {
  const order = [];
  const events = [];
  const firstLoad = deferred();
  const secondLoad = deferred();
  const firstStarted = deferred();
  const secondStarted = deferred();
  const createRuntimeLifecycle = loadLifecycle({
    // `lifecycle.ts` reads the user-data path and subscribes to power events
    // through `app`; the restore scenario touches neither behaviour.
    electron: { app: { getPath: () => "/pi-test", on() {}, getVersion: () => "0.0.0-test" } },
    "node:fs": { mkdirSync() {} },
    "node:path": { join: (...parts) => parts.join("/") },
    "@pi-workspace/shared": {
      APP_NAME: "PI Desktop",
      APP_VERSION: "0.0.0-test",
      ErrorCodes: { HOST_UNAVAILABLE: "HOST_UNAVAILABLE" },
      IPC: { event: { hostStatus: "hostStatus", pluginChanged: "pluginChanged" } },
      PROTOCOL_VERSION: "test",
    },
    "../linux-glibc": {
      isGlibcUnsupportedError: () => false,
      GLIBC_UNSUPPORTED_STATUS: "unsupported glibc",
    },
    "../host-boot-diagnostics": {
      detectRuntimeArch: () => ({ mismatch: false }),
    },
    "../plugin-display-locale": { syncPluginDisplayLocale: async () => {} },
    // The "is this pid still running" probe behind the crash-retry path; the
    // restore scenario never reaches it.
    "./instance.ts": { isProcessAlive: () => false },
    // A run marker records an unclean exit and is read on the next start; the
    // lifecycle imports it, so the restore scenario needs it stubbed even
    // though nothing here reads a previous run back.
    // The restart-forensics trio: the restore scenario asserts on plugin load
    // order, so these only need to answer "nothing to report".
    "../crash-report.js": { countCrashDumpsSince: () => 0 },
    "../crash-forensics.js": { missingDumpForensicsWanted: () => false, writeCrashForensicsReport: () => {} },
    "../run-verdict.js": { judgePreviousRun: () => null, previousRunVerdictLevel: () => "ok" },
    "../run-marker.js": {
      setRunMarkerDirectory: () => {},
      writeRunMarker: () => {},
      // Read once at startup to decide whether the previous exit was unclean:
      // `{ used, marker }` is the shape `bootBackends` reads.
      capturedPreviousRunMarker: () => ({ used: false, marker: null }),
      readRunMarker: () => null,
      readLastExitReason: () => null,
      startRunMarkerHeartbeat: () => () => {},
      readRunMarker: () => null,
      describeUnfinishedRun: () => null,
      readLastExitReason: () => null,
    },
    "@pi-workspace/host-runtime": {
      RuntimeSupervisor: class {
        superviseRestart() {
          return Promise.resolve();
        }
      },
    },
  });
  const listedPlugins = [
    { id: "demo.first", path: "/plugins/first", enabled: true, permissions: [] },
    { id: "demo.second", path: "/plugins/second", enabled: true, permissions: [], source: "dev" },
  ];
  const runtimeState = {
    host: {
      call: async (method) => {
        if (method === "settings.get") return {};
        if (method === "workspace.get") return { workspace: { path: "/workspace" } };
        if (method === "plugins.list") return { plugins: listedPlugins };
        throw new Error(`unexpected host call: ${method}`);
      },
    },
    sidecar: null,
  };
  const plugins = {
    setServices() {},
    loadFromPath: async (path) => {
      if (path === "/plugins/first") {
        firstStarted.resolve();
        await firstLoad.promise;
        order.push("loaded:first");
      } else {
        secondStarted.resolve();
        await secondLoad.promise;
        order.push("loaded:second");
      }
    },
    watchDevPlugin: () => order.push("watched:second"),
  };
  const lifecycle = createRuntimeLifecycle({
    runtimeState,
    dataDir: "/tmp/pi-desktop-test",
    logger: { app: (_area, _level, message, details) => {
      if (message === "plugin restored") order.push(`restored:${details.pluginId}`);
    } },
    sendToRenderer: (channel, payload) => {
      events.push({ channel, payload });
      order.push(`sent:${payload.reason}`);
    },
    startHost: async () => {},
    startSidecar: async () => {},
    drainApprovedPlanExecutions: async () => {},
    applyNetworkProxyFromAppSettings: async () => {},
    plugins,
    setCurrentWorkspacePath: () => {},
    rememberPluginScopes: () => {},
    refreshUserMcp: async () => {},
    isQuitting: () => false,
    getDisplayLocale: () => "en",
  });

  const boot = lifecycle.bootBackends();
  await firstStarted.promise;
  assert.deepEqual(events, [], "the renderer stays untouched while restore is in flight");
  firstLoad.resolve();
  await secondStarted.promise;
  assert.deepEqual(events, [], "the event waits for the entire restore pass");
  secondLoad.resolve();
  await boot;

  assert.deepEqual(events, [{
    channel: "pluginChanged",
    payload: { reason: "restore" },
  }]);
  assert.ok(order.indexOf("loaded:second") < order.indexOf("sent:restore"));
  assert.ok(order.indexOf("watched:second") < order.indexOf("sent:restore"));
});
