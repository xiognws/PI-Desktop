#!/usr/bin/env node
/**
 * Bundled plugins load (E2E-PLUGIN-bundled-boot-*).
 *
 * Boots the real app against an isolated data root and asserts that every plugin
 * this build ships ends up loaded: host-core reconciled a row for it, the app
 * reported it ready, and the path it loaded from is the data-directory mirror.
 *
 * The mirror is the point. A source checkout's plugins live below
 * `apps/desktop`, whose `"type": "module"` claims every `.js` beneath it, and a
 * CommonJS plugin main cannot load from there — nor can a plugin that
 * `require()`s its own sibling files. Packaged builds never show it. This suite
 * is what fails when that regression comes back, for all plugins at once.
 *
 * Prerequisites: built JS packages, the desktop bundle, Electron, and a
 * host-core binary (PI_DESKTOP_HOST_BIN overrides the lookup).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { bundledPluginIds, bundledPluginsDir } from "./e2e/bundled-plugins.mjs";
import { assertDesktopBuild, pluginWindowArgs, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
const configuredRoot = process.env.E2E_ROOT;
const runRoot = configuredRoot ? resolve(configuredRoot) : mkdtempSync(join(realpathSync(tmpdir()), "pi-bundled-"));
const dataRoot = join(runRoot, "root");
const dataDir = join(dataRoot, "data");
const homeDir = join(runRoot, "home");
const keepArtifacts = process.env.E2E_KEEP_ARTIFACTS === "1";
const debug = process.env.DEBUG_E2E === "1";

const results = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function check(what, ok, detail = "") {
  results.push({ ok, what });
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
  assert.ok(ok, what);
}

async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/**
 * The instance guard claims `<dataRoot>/runtime/leader.lock`, so an isolated
 * data directory alone still collides with the app the user has open.
 */
function isolatedEnv(extra) {
  mkdirSync(homeDir, { recursive: true });
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    PI_DESKTOP_DATA_ROOT: dataRoot,
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_CODING_AGENT_DIR: join(homeDir, ".pi", "agent"),
  };
}

function launchElectron(electronBinary, hostBin, mcpPort, cdpPort) {
  const child = spawn(electronBinary, pluginWindowArgs(join(runRoot, "profile"), cdpPort), {
    cwd: join(root, "apps", "desktop"),
    env: isolatedEnv({
      PI_DESKTOP_HOST_BIN: hostBin,
      PI_DESKTOP_MCP_CONTROL: "1",
      PI_DESKTOP_MCP_PORT: String(mcpPort),
      ELECTRON_RENDERER_URL: "",
      PI_DESKTOP_START_MAXIMIZED: "0",
    }),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      output = `${output}${chunk}`.slice(-12_000);
      if (debug) process.stderr.write(`[electron] ${chunk}`);
    });
  }
  return { child, output: () => output };
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((done) => child.once("close", done));
  const kill = (signal) => {
    try {
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      else process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  kill("SIGTERM");
  const timedOut = await Promise.race([closed.then(() => false), new Promise((done) => setTimeout(() => done(true), 3_000))]);
  if (timedOut) {
    kill("SIGKILL");
    await closed;
  }
}

async function waitForControl(mcpPort, electron) {
  const deadline = Date.now() + 90_000;
  let last = "file not found";
  while (Date.now() < deadline) {
    if (electron.child.exitCode !== null) throw new Error(`Electron exited early:\n${electron.output()}`);
    try {
      const info = JSON.parse(readFileSync(join(dataDir, "mcp-control.json"), "utf8"));
      if (info?.active === true && typeof info.token === "string" && new URL(info.url).port === String(mcpPort)) return;
      last = "control plane not active";
    } catch (error) {
      last = error.message;
    }
    await sleep(100);
  }
  throw new Error(`MCP control plane not ready: ${last}\n${electron.output()}`);
}

function registryRows() {
  return JSON.parse(readFileSync(join(dataDir, "plugins", "registry.json"), "utf8"));
}

function pluginLog() {
  const path = join(dataDir, "logs", "app", "plugin.log");
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

async function main() {
  const hostBin = resolveHostBinary();
  const { electronBinary } = resolveElectronBinary(root);
  assertDesktopBuild(root);
  const shipped = bundledPluginsDir(root);
  const ids = bundledPluginIds(shipped);
  check("this build ships bundled plugins", ids.length > 0, `${ids.length} manifests under ${shipped}`);

  const mcpPort = await freePort();
  const cdpPort = await freePort();
  let electron;
  try {
    electron = launchElectron(electronBinary, hostBin, mcpPort, cdpPort);
    await waitForControl(mcpPort, electron);

    // Give the last plugin loads a moment to settle after the control plane:
    // readiness is written per plugin, not as one batch marker.
    const mirrorRoot = join(dataDir, "plugins", "builtin");
    const deadline = Date.now() + 60_000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = registryRows();
      const ready = ids.every((id) => rows.some((row) => row.id === id && row.status === "ready"));
      if (ready) break;
      await sleep(200);
    }

    const missing = ids.filter((id) => !rows.some((row) => row.id === id));
    check("every bundled plugin has a registry row", missing.length === 0, missing.join(", ") || `${ids.length} rows`);

    const notReady = rows.filter((row) => ids.includes(row.id) && row.status !== "ready");
    check(
      "every bundled plugin is ready",
      notReady.length === 0,
      notReady.map((row) => `${row.id}=${row.status}`).join(", ") || `${ids.length} ready`,
    );

    const fromSource = rows.filter((row) => ids.includes(row.id) && !resolve(row.path).startsWith(resolve(mirrorRoot)));
    check(
      "every bundled plugin loads from the data-directory mirror",
      fromSource.length === 0,
      fromSource.map((row) => `${row.id} -> ${row.path}`).join(", ") || mirrorRoot,
    );

    const dev = rows.filter((row) => ids.includes(row.id) && row.dev === true);
    check("no bundled plugin is loaded as a development plugin", dev.length === 0, dev.map((row) => row.id).join(", "));

    const duplicated = ids.filter((id) => rows.filter((row) => row.id === id).length > 1);
    check("no bundled plugin is registered twice", duplicated.length === 0, duplicated.join(", "));

    const failures = pluginLog().filter((entry) => entry.event === "plugin.restore.failed");
    check(
      "no bundled plugin failed to load",
      failures.length === 0,
      failures.map((entry) => `${entry.pluginId}: ${String(entry.data).slice(0, 80)}`).join(" | ") || "plugin.log clean",
    );
  } finally {
    await stop(electron?.child);
  }
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`FAIL bundled plugins boot E2E runner — ${error?.stack || error}`);
}
const passed = results.filter((result) => result.ok).length;
console.log(`SUMMARY ${passed}/${results.length} passed`);
if (failed || passed !== results.length || results.length === 0) {
  writeFileSync(join(runRoot, "runner-error.txt"), "see console output\n");
  process.exitCode = 1;
  console.error(`E2E artifacts retained at ${runRoot}`);
} else if (!keepArtifacts && !configuredRoot) {
  rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} else {
  console.error(`E2E artifacts retained at ${runRoot}`);
}
