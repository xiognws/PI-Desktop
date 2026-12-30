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

const LIFECYCLE_MOCKS = {
  "node:fs": { mkdirSync() {} },
  "node:path": { join: (...parts) => parts.join("/") },
  "@pi-desktop/shared": {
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
    DB_SCHEMA_TOO_NEW_STATUS: "schema too new",
    detectRuntimeArch: () => ({ mismatch: false }),
    schemaTooNewOf: () => null,
  },
  "../plugin-display-locale": { syncPluginDisplayLocale: async () => {} },
  "@pi-desktop/host-runtime": {
    RuntimeSupervisor: class {
      superviseRestart() {
        return Promise.resolve();
      }
    },
  },
};

function buildLifecycle({ listedPlugins, plugins, logger, sendToRenderer }) {
  const createRuntimeLifecycle = loadLifecycle(LIFECYCLE_MOCKS);
  return createRuntimeLifecycle({
    runtimeState: {
      host: {
        call: async (method) => {
          if (method === "settings.get") return {};
          if (method === "workspace.get") return { workspace: { path: "/workspace" } };
          if (method === "plugins.list") return { plugins: listedPlugins };
          throw new Error(`unexpected host call: ${method}`);
        },
      },
      sidecar: null,
    },
    dataDir: "/tmp/pi-desktop-test",
    logger: logger ?? { app() {} },
    sendToRenderer: sendToRenderer ?? (() => {}),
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
}

test("plugin restore overlaps loads in a bounded pool and claims in list order", async () => {
  const total = 10;
  const listedPlugins = Array.from({ length: total }, (_unused, index) => ({
    id: `p${index}`,
    path: `/plugins/p${index}`,
    enabled: true,
    permissions: [],
  }));
  const started = [];
  const startedGates = Array.from({ length: total }, deferred);
  const finishGates = Array.from({ length: total }, deferred);
  const order = [];
  const events = [];
  const plugins = {
    setServices() {},
    loadFromPath: async (pluginPath) => {
      const index = Number(pluginPath.slice("/plugins/p".length));
      started.push(index);
      startedGates[index].resolve();
      await finishGates[index].promise;
      order.push(`loaded:p${index}`);
    },
    watchDevPlugin: () => {},
  };
  const lifecycle = buildLifecycle({
    listedPlugins,
    plugins,
    logger: {
      app: (_area, _level, message, details) => {
        if (message === "plugin restored") order.push(`restored:${details.pluginId}`);
      },
    },
    sendToRenderer: (channel, payload) => {
      events.push({ channel, payload });
      order.push(`sent:${payload.reason}`);
    },
  });

  const boot = lifecycle.bootBackends();
  await startedGates[7].promise;
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7], "the pool width caps how many loads run at once");
  assert.deepEqual(events, [], "the renderer stays untouched while restore is in flight");

  // A freed slot claims the next plugin in list order.
  finishGates[0].resolve();
  await startedGates[8].promise;
  assert.equal(started[8], 8);
  finishGates[1].resolve();
  await startedGates[9].promise;
  assert.equal(started[9], 9);

  for (const gate of finishGates) gate.resolve();
  await boot;

  assert.deepEqual(events, [{ channel: "pluginChanged", payload: { reason: "restore" } }]);
  assert.equal(order.filter((entry) => entry.startsWith("restored:")).length, total);
  for (let index = 0; index < total; index += 1) {
    assert.ok(order.indexOf(`loaded:p${index}`) < order.indexOf("sent:restore"));
  }
});

test("a failing plugin restore is isolated and the pass still notifies the renderer", async () => {
  const listedPlugins = [
    { id: "first", path: "/plugins/first", enabled: true, permissions: [] },
    { id: "broken", path: "/plugins/broken", enabled: true, permissions: [] },
    { id: "third", path: "/plugins/third", enabled: true, permissions: [], source: "dev" },
  ];
  const firstLoad = deferred();
  const thirdLoad = deferred();
  const order = [];
  const events = [];
  const failures = [];
  const plugins = {
    setServices() {},
    loadFromPath: async (pluginPath) => {
      if (pluginPath === "/plugins/broken") throw new Error("boom");
      if (pluginPath === "/plugins/first") {
        await firstLoad.promise;
        order.push("loaded:first");
      } else {
        await thirdLoad.promise;
        order.push("loaded:third");
      }
    },
    watchDevPlugin: (pluginId) => order.push(`watched:${pluginId}`),
  };
  const lifecycle = buildLifecycle({
    listedPlugins,
    plugins,
    logger: {
      app: (_area, _level, message, details) => {
        if (message === "plugin restored") order.push(`restored:${details.pluginId}`);
        if (message === "plugin restore failed") failures.push(details);
      },
    },
    sendToRenderer: (channel, payload) => {
      events.push({ channel, payload });
      order.push(`sent:${payload.reason}`);
    },
  });

  const boot = lifecycle.bootBackends();
  await new Promise((done) => setImmediate(done));
  // The broken plugin has already failed; its siblings are still in flight.
  assert.deepEqual(failures.map((entry) => entry.pluginId), ["broken"]);
  assert.deepEqual(events, []);
  firstLoad.resolve();
  thirdLoad.resolve();
  await boot;

  assert.deepEqual(events, [{ channel: "pluginChanged", payload: { reason: "restore" } }]);
  assert.ok(order.includes("restored:first"));
  assert.ok(order.includes("restored:third"));
  assert.ok(order.includes("watched:third"));
  assert.ok(order.every((entry) => entry !== "restored:broken"));
  for (const step of ["loaded:first", "restored:first", "loaded:third", "watched:third", "restored:third"]) {
    assert.ok(order.indexOf(step) < order.indexOf("sent:restore"), `${step} precedes the restore event`);
  }
  assert.ok(order.indexOf("loaded:third") < order.indexOf("watched:third"));
});
