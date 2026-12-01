import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

// Each scenario pins `import.meta.env` deterministically via Vite's `define`
// so NODE_ENV leakage from the test runner cannot flip the switch, and each
// load uses a fresh module URL so every test gets its own module instance
// (Vite's SSR cache is keyed by resolved URL).
let moduleToken = 0;

async function loadDiagnostics(env) {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    mode: "production",
    define: {
      "import.meta.env.DEV": String(Boolean(env.DEV)),
      "import.meta.env.PROD": String(Boolean(env.PROD)),
      "import.meta.env.MODE": JSON.stringify(env.MODE),
    },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const url = `/src/lib/render-diagnostics.ts?rd-token=${moduleToken += 1}`;
    return await server.ssrLoadModule(url);
  } finally {
    await server.close();
  }
}

test("development diagnostics retain bounded content-free phase samples", async () => {
  const diagnostics = await loadDiagnostics({ DEV: true, PROD: false, MODE: "test" });
  diagnostics.clearRenderDiagnosticSamples();
  for (let index = 0; index < 100; index += 1) {
    const finish = diagnostics.beginRenderDiagnostic("chat-link-scan", {
      sourceLength: 50_000,
      inputNodeCount: 4,
    });
    finish({ workCodeUnits: 100_000, reason: index === 99 ? "scan-budget" : undefined });
  }
  const samples = diagnostics.readRenderDiagnosticSamples();
  assert.equal(samples.length, 128);
  assert.equal(samples.at(-1).reason, "scan-budget");
  assert.ok(samples.every((sample) => sample.stage === "chat-link-scan"));
  assert.doesNotMatch(JSON.stringify(samples), /secret|workspace|payload/);
});

test("production diagnostics are off by default, switchable, and expose the console API", async () => {
  const diagnostics = await loadDiagnostics({ DEV: false, PROD: true, MODE: "production" });
  // No localStorage / no window in this sandbox: production default is off.
  assert.equal(typeof diagnostics.enableRenderDiagnostics, "function");
  assert.equal(typeof diagnostics.disableRenderDiagnostics, "function");
  diagnostics.clearRenderDiagnosticSamples();
  const noop = diagnostics.beginRenderDiagnostic("session-switch", { messageCount: 3 });
  noop({ reason: "pane-ready" });
  assert.equal(
    diagnostics.readRenderDiagnosticSamples().length,
    0,
    "off in production by default",
  );

  // enable() flips the cached switch on without touching storage.
  diagnostics.enableRenderDiagnostics();
  const finish = diagnostics.beginRenderDiagnostic("session-switch", { messageCount: 3 });
  finish({ reason: "pane-ready" });
  assert.equal(diagnostics.readRenderDiagnosticSamples().length, 2, "records once enabled");
  assert.equal(diagnostics.readRenderDiagnosticSamples().at(-1).reason, "pane-ready");

  // disable() stops recording again.
  diagnostics.disableRenderDiagnostics();
  const noop2 = diagnostics.beginRenderDiagnostic("session-switch", { messageCount: 3 });
  noop2({ reason: "settled" });
  assert.equal(
    diagnostics.readRenderDiagnosticSamples().length,
    2,
    "records nothing once disabled",
  );
});

test("the one-off production switch is stored under a stable key and read once at load", async () => {
  const source = await readFile(
    new URL("../src/lib/render-diagnostics.ts", import.meta.url),
    "utf8",
  );
  // The key name and its semantics live in exactly one place.
  assert.match(source, /const RENDER_DIAGNOSTICS_STORAGE_KEY = "pi-desktop:render-diagnostics"/);
  assert.match(source, /value !== null && value !== "0" && value !== "false"/);
  // Read once at module load and cached: `enabled()` must not touch localStorage itself.
  assert.match(source, /let runtimeEnabled =/);
  assert.match(source, /function enabled\(\): boolean \{\s*return runtimeEnabled;/);
  // The console API is always attached and gains enable/disable.
  assert.match(
    source,
    /window\.__piDesktopRenderDiagnostics = \{\s*clear: clearRenderDiagnosticSamples,\s*read: readRenderDiagnosticSamples,\s*enable: enableRenderDiagnostics,\s*disable: disableRenderDiagnostics,/,
  );
});
