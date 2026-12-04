import { readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const mainSource = await readMainSource();
const installationSource = await readFile(new URL("../electron/main/installation.ts", import.meta.url), "utf8");
const entrySource = await readFile(new URL("../electron/main/entry.ts", import.meta.url), "utf8");
const activationSource = await readFile(
  new URL("../electron/main/bootstrap/app-activation.ts", import.meta.url),
  "utf8",
);
const require = createRequire(import.meta.url);
const { build } = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url))("esbuild");
const bundledEntry = await build({
  stdin: { contents: 'export * from "./installation"; import "./entry";', resolveDir: fileURLToPath(new URL("../electron/main/", import.meta.url)), loader: "ts" },
  // A CJS build also rejects an accidentally reintroduced top-level await.
  bundle: true, platform: "node", format: "cjs", write: false,
  plugins: [{ name: "installation-external-boundaries", setup(builder) {
    // The boot path only needs the shared constants, so the test stubs the
    // barrel instead of linking the whole package. Keep it to the two modules
    // the installation entry actually reads: the protocol table and the data
    // root layout. Both are free of `node:` imports.
    builder.onResolve({ filter: /^@pi-workspace\/shared$/ }, () => ({ path: "shared-boot-stub", namespace: "installation-test-boundary" }));
    builder.onLoad({ filter: /^shared-boot-stub$/, namespace: "installation-test-boundary" }, () => ({
      contents: [
        'export * from "./protocol.ts";',
        'export * from "./pi-home.ts";',
      ].join("\n"),
      loader: "js",
      // The stub is virtual, so esbuild needs the directory the relative
      // re-exports resolve against.
      resolveDir: fileURLToPath(new URL("../../../packages/shared/src/", import.meta.url)),
    }));
    builder.onResolve({ filter: /^electron$|^\.\/(logger|main-process-errors|index|storage\/bootstrap)$/ }, (args) => ({ path: args.path, namespace: "installation-test-boundary" }));
    builder.onLoad({ filter: /.*/, namespace: "installation-test-boundary" }, (args) => {
      if (args.path === "electron") return { contents: "export const app = globalThis.__installationHarness.app; export class BrowserWindow { static getAllWindows() { return []; } } export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) }; export const nativeTheme = { shouldUseDarkColors: false };" };
      if (args.path === "./logger") return { contents: "export function ignoreBrokenStdio() {}" };
      if (args.path === "./main-process-errors") return { contents: "export function installMainProcessErrorHandlers() {}" };
      if (args.path === "./storage/bootstrap") return { contents: "export function prepareStorage(root, override) { return globalThis.__installationHarness.prepareStorage(root, override); }" };
      return { contents: "globalThis.__installationHarness.bootCount++;" };
    });
  } }],
});

async function launchInstallation(t, { override, development = false, managed = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-installation-test-"));
  const originalArgv = process.argv;
  const originalEnvironment = { data: process.env.PI_DESKTOP_DATA_DIR, development: process.env.PI_DESKTOP_DEV };
  t.after(async () => {
    process.argv = originalArgv;
    for (const [key, value] of [["PI_DESKTOP_DATA_DIR", originalEnvironment.data], ["PI_DESKTOP_DEV", originalEnvironment.development]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete globalThis.__installationHarness;
    await rm(root, { recursive: true, force: true });
  });
  if (override === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
  else process.env.PI_DESKTOP_DATA_DIR = override;
  delete process.env.PI_DESKTOP_DEV;
  process.argv = [originalArgv[0], "installation-test", ...(managed ? ["--pi-managed-storage"] : [])];
  const calls = []; const storageCalls = [];
  let finishStorage;
  const storageReady = new Promise((resolve) => { finishStorage = resolve; });
  const harness = {
    bootCount: 0,
    app: {
      isPackaged: !development,
      setName: (name) => calls.push(["name", name]),
      // The boot breadcrumb records the running version, so the harness has to
      // answer it the way the real `app` does.
      getVersion: () => "0.0.0-test",
      getPath: () => join(root, "appData"),
      setPath: (...args) => calls.push(["path", ...args]),
      setAppUserModelId: () => {},
      requestSingleInstanceLock: () => { calls.push(["lock"]); return true; },
      quit: () => calls.push(["quit"]),
      exit: (code) => calls.push(["exit", code]),
      on: () => {},
      once: () => {},
      // A launch that never becomes ready never draws the launch mark, which is
      // exactly the state these installation tests want to observe.
      whenReady: () => new Promise(() => {}),
      commandLine: { hasSwitch: () => false, appendSwitch: () => {} },
    },
    prepareStorage: (...args) => { storageCalls.push(args); return storageReady; },
  };
  globalThis.__installationHarness = harness;
  const entry = join(root, "entry.cjs");
  await writeFile(entry, bundledEntry.outputFiles[0].text);
  const installation = require(entry);
  return { installation, calls, storageCalls, harness, finishStorage };
}

test("no launch asks Electron for a single-instance lock", () => {
  // Several clients share one data directory by design: each gets its own
  // window, its own host, and its own `<dataDir>/runtime/<pid>` slice, and one
  // elected leader owns what may exist once per machine. The decision is a
  // stated policy in `runtime/instance.ts`, not a literal in this module.
  assert.match(installationSource, /singleInstanceRequired = instanceLaunchPolicy\(\)\.singleInstanceLock/);
  assert.match(installationSource, /import \{ instanceLaunchPolicy \} from "\.\/runtime\/instance"/);
  // Nothing here touches the data directory before the profile is settled: the
  // logger creates the log tree and the outbox rewrites queued appends.
  assert.doesNotMatch(installationSource, /new Logger\(|new PersistenceOutbox\(|prepareStorage\(/);
  assert.match(entrySource, /from ["']\.\/installation["']/);
  assert.match(entrySource, /prepareStorage\([\s\S]*?\.then\([\s\S]*?import\(["']\.\/index["']\)/);
});

test("the ready and quit guards stay, but a launch can no longer lose the lock", () => {
  // The guards read `hasSingleInstanceLock`, which no path can turn false now;
  // they remain the boot path's "this process is allowed to run" assertion and
  // the reason a second window is never created on top of a running one.
  const ready = mainSource.slice(mainSource.indexOf("app.whenReady().then("));
  const readyPrologue = ready.slice(0, ready.indexOf("createTray()"));
  assert.match(readyPrologue, /if \(!hasSingleInstanceLock\) return;/);

  const beforeQuit = mainSource.slice(mainSource.indexOf('app.on("before-quit"'));
  const beforeQuitPrologue = beforeQuit.slice(
    0,
    beforeQuit.indexOf("shutdownPromise = "),
  );
  assert.match(beforeQuitPrologue, /if \(!hasSingleInstanceLock\) return;/);
});

test("a second launch opens its own window instead of raising the running one", () => {
  // Electron only emits `second-instance` to a lock holder, so with no lock no
  // handler can fire; leaving one behind would restore the focus-stealing
  // behaviour the moment somebody re-enabled the lock.
  assert.doesNotMatch(activationSource, /app\.on\("second-instance"/);
  assert.doesNotMatch(entrySource, /app\.on\("second-instance"/);
  // macOS keeps the behaviour that belongs to it: activation with no visible
  // window restores one.
  assert.match(activationSource, /app\.on\("activate", restoreMainWindow\)/);
});

test("an explicit data directory is still read as the profile, not as a lock decision", () => {
  // The lock used to be the flag that said "the caller named the directory".
  // Those are two questions: the storage bootstrap must keep honouring an
  // explicit root even though no launch takes a lock any more.
  assert.match(installationSource, /export const explicitDataDir = dataDirWasExplicit;/);
  assert.match(entrySource, /prepareStorage\(defaultDataDir, explicitDataDir\)/);
  assert.doesNotMatch(entrySource, /!singleInstanceRequired/);
  // The flag is read after a managed restart drops the inherited root: reading it
  // first would treat an inherited root as the caller's own choice.
  const managedDrop = installationSource.indexOf('delete process.env.PI_DESKTOP_DATA_DIR');
  const explicitFlag = installationSource.indexOf('const dataDirWasExplicit =');
  assert.ok(managedDrop >= 0 && explicitFlag > managedDrop);
});

test("managed relaunch clears the published root before locking and scheduling storage", { timeout: 60_000 }, async (t) => {
  const value = await launchInstallation(t, { override: join(tmpdir(), "previous-published-root"), managed: true });
  // The inherited override is gone; what the build publishes for itself may stay.
  assert.notEqual(process.env.PI_DESKTOP_DATA_DIR, join(tmpdir(), "previous-published-root"));
  assert.ok(
    process.env.PI_DESKTOP_DATA_DIR === undefined ||
      process.env.PI_DESKTOP_DATA_DIR === value.installation.defaultDataDir,
  );
  assert.equal(value.installation.singleInstanceRequired, false);
  assert.equal(value.installation.hasSingleInstanceLock, true);
  // Nothing asks for the machine-wide lock: a managed restart is a normal
  // launch of its own instance, not a duplicate of a running app.
  assert.equal(value.calls.filter(([kind]) => kind === "lock").length, 0);
  assert.equal(value.calls.some(([kind]) => kind === "quit"), false);
  assert.deepEqual(value.storageCalls, [[value.installation.defaultDataDir, false]]);
  assert.equal(value.harness.bootCount, 0, "runtime must wait for storage preparation");
  value.finishStorage();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(value.harness.bootCount, 1);
});

test("an explicit profile override is handed to storage as the chosen root", { timeout: 60_000 }, async (t) => {
  const override = join(tmpdir(), "explicit-installation-profile");
  const value = await launchInstallation(t, { override });
  assert.equal(process.env.PI_DESKTOP_DATA_DIR, override);
  assert.equal(value.installation.singleInstanceRequired, false);
  assert.equal(value.installation.hasSingleInstanceLock, true);
  assert.equal(value.installation.explicitDataDir, true);
  assert.equal(value.installation.defaultDataDir, override);
  assert.equal(value.calls.some(([kind]) => kind === "lock" || kind === "quit"), false);
  assert.deepEqual(value.storageCalls, [[override, true]]);
  value.finishStorage();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(value.harness.bootCount, 1);
});

test("a second launch prepares storage and boots its own runtime", { timeout: 60_000 }, async (t) => {
  const value = await launchInstallation(t, {});
  assert.equal(value.installation.hasSingleInstanceLock, true);
  assert.equal(value.calls.some(([kind]) => kind === "quit"), false);
  assert.equal(value.installation.explicitDataDir, false);
  // The managed profile is not named by the caller, so storage preferences are
  // read (`overridden: false`) exactly as before.
  assert.deepEqual(value.storageCalls, [[value.installation.defaultDataDir, false]]);
  assert.equal(value.harness.bootCount, 0);
  value.finishStorage();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(value.harness.bootCount, 1);
});

test("development installation applies its separate profile before booting", { timeout: 60_000 }, async (t) => {
  const value = await launchInstallation(t, { development: true });
  assert.equal(value.installation.isDevelopmentBuild, true);
  assert.equal(value.calls.some(([kind]) => kind === "lock"), false);
  const pathIndex = value.calls.findIndex(([kind, path]) => kind === "path" && path === "userData");
  // The fallback profile only applies on a machine with no data drive; when the
  // release root exists it is used instead and there is no userData call to order.
  if (pathIndex >= 0) {
    // A checkout publishes `<root>/userdata-dev`; the app-data fallback keeps the
    // historical "Pi-Workspace Dev" profile.
    const applied = value.calls[pathIndex][2];
    assert.ok(
      applied.endsWith("userdata-dev") || applied.endsWith("Pi-Workspace Dev"),
      `unexpected development profile: ${applied}`,
    );
  }
  // A checkout that can reach the release data root uses it; the `.pi-desktop-dev`
  // fallback only exists for a machine with no data drive.
  assert.ok(value.installation.defaultDataDir.length > 0);
  value.finishStorage();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(value.harness.bootCount, 1);
});
