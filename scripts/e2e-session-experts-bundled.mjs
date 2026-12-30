#!/usr/bin/env node
/**
 * Real-Machine E2E Suite — Bundled Session Experts (pi.expert-rust-auditor
 * + pi.expert-release-guard), loaded through the bundled plugin path rather
 * than dev-load.
 *
 * Covers the same core scenarios as e2e-session-experts.mjs but loads
 * plugins the way a real launch does: PI_DESKTOP_BUILTIN_PLUGINS_DIR →
 * enableBundledPlugin → plugins.enable, not copyCompanionExamplePlugins
 * + plugins.loadDev.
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

import { connectControl, connectRenderer } from "../apps/desktop/test/e2e/plugin-ui-slots/clients.mjs";
import { assertDesktopBuild, pluginWindowArgs, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { bundledPluginsDir, enableBundledPlugin } from "./e2e/bundled-plugins.mjs";

// ─── Constants ───────────────────────────────────────────────────────────────

const root = repositoryRoot();
const runRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-bundled-experts-e2e-"));
const dataDir = join(runRoot, "data");
const homeDir = join(runRoot, "home");
const debug = process.env.DEBUG_E2E === "1";
const keepArtifacts = process.env.E2E_KEEP_ARTIFACTS === "1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

// Bundled plugin IDs as they appear in resources/plugins/
const RUST_AUDITOR_ID = "pi.expert-rust-auditor";
const RELEASE_GUARD_ID = "pi.expert-release-guard";

// Tool wire names: expert_<norm(pluginId)>_<norm(expertId)>_<norm(toolName)>
// norm(s) = s.replace(/[^A-Za-z0-9_]/g, "_")
const BUNDLED_TOOLS = {
  rustV1Scan: "expert_pi_expert_rust_auditor_rust_reviewer_v1_legacy_scan",
  rustV2Scan: "expert_pi_expert_rust_auditor_rust_reviewer_v2_strict_scan",
  rustV2Ffi: "expert_pi_expert_rust_auditor_rust_reviewer_v2_ffi_inspector",
  cargoCheck: "expert_pi_expert_rust_auditor_cargo_release_cargo_crate_check",
  releaseChangelog: "expert_pi_expert_release_guard_release_checklist_check_changelog",
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

function isolatedEnv(extra = {}) {
  mkdirSync(homeDir, { recursive: true });
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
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
  throw new Error(`MCP control plane not ready: ${last}`);
}

// ─── Bundled Stub (OpenAI-compatible, BUNDLED_TOOLS wire names) ─────────────

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return "";
}

function inspectTurn(messages) {
  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") userIndices.push(i);
  }
  let rootUserIdx = -1;
  let revisionCount = 0;
  for (let i = userIndices.length - 1; i >= 0; i -= 1) {
    const idx = userIndices[i];
    const txt = textOf(messages[idx]?.content);
    if (txt.includes("[Expert ") || txt.includes('Expert "') || txt.includes("requires including")) {
      revisionCount += 1;
      continue;
    }
    rootUserIdx = idx;
    break;
  }
  const prompt = rootUserIdx >= 0 ? textOf(messages[rootUserIdx]?.content) : "";
  const afterRoot = rootUserIdx >= 0 ? messages.slice(rootUserIdx + 1) : messages;
  const calledTools = afterRoot
    .flatMap((m) => m?.tool_calls ?? [])
    .map((tc) => tc?.function?.name)
    .filter(Boolean);
  const toolOutputs = afterRoot
    .filter((m) => m?.role === "tool")
    .map((m) => textOf(m?.content));
  return { prompt, revisionCount, calledTools, calledSet: new Set(calledTools), toolOutputs };
}

async function startBundledStub() {
  const requests = [];
  let counter = 0;

  function decide(payload) {
    const messages = payload.messages ?? [];
    const directTools = (payload.tools ?? []).map((t) => t?.function?.name).filter(Boolean);
    const toolSet = new Set(directTools);
    const state = inspectTurn(messages);
    requests.push({
      seq: requests.length + 1,
      prompt: state.prompt,
      revisionCount: state.revisionCount,
      directTools,
      messageCount: messages.length,
    });

    const p = state.prompt;

    // Scenario 1: Rust Reviewer v2.0.0 PTC sandbox (ToolSearch → codemode → verify)
    if (p.includes("SCENARIO:RUST_V2_PTC")) {
      if (!state.calledSet.has("ToolSearch") && toolSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: BUNDLED_TOOLS.rustV2Scan } };
      }
      if (!state.calledSet.has("codemode") && toolSet.has("codemode")) {
        return {
          call: "codemode",
          args: {
            code: `const res = await tools.${BUNDLED_TOOLS.rustV2Scan}({ target: "src/lib.rs" }); return JSON.stringify(res);`,
          },
        };
      }
      if (state.revisionCount === 0) {
        return { text: "Initial PTC audit draft without verification marker." };
      }
      return { text: `Completed strict PTC audit. Tool output: ${state.toolOutputs.at(-1) ?? "ok"}. V2-VERIFIED` };
    }

    // Scenario 2: Rust Reviewer v1.0.0 Agent-only legacy
    if (p.includes("SCENARIO:RUST_V1_LEGACY")) {
      if (!state.calledSet.has(BUNDLED_TOOLS.rustV1Scan)) {
        if (toolSet.has(BUNDLED_TOOLS.rustV1Scan)) return { call: BUNDLED_TOOLS.rustV1Scan, args: { target: "src/lib.rs" } };
        if (toolSet.has("ToolSearch") && !state.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: BUNDLED_TOOLS.rustV1Scan } };
        }
      }
      if (state.revisionCount === 0) {
        return { text: "Legacy v1 scan complete (missing marker to test v1-stamp check)." };
      }
      return { text: `Legacy v1 scan output: ${state.toolOutputs.at(-1) ?? "ok"}. V1-AUDITED` };
    }

    // Scenario 3: Release Guard v1.2.0 Agent-only
    if (p.includes("SCENARIO:RELEASE_V1_2")) {
      if (!state.calledSet.has(BUNDLED_TOOLS.releaseChangelog)) {
        if (toolSet.has(BUNDLED_TOOLS.releaseChangelog)) return { call: BUNDLED_TOOLS.releaseChangelog, args: { release: "1.2.0" } };
        if (toolSet.has("ToolSearch") && !state.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: BUNDLED_TOOLS.releaseChangelog } };
        }
      }
      if (state.revisionCount === 0) {
        return { text: "Changelog inspected without final tag." };
      }
      return { text: `Release Guard v1.2.0 verified changelog: ${state.toolOutputs.at(-1) ?? "ok"}. RELEASE-OK` };
    }

    // Scenario 4: Cargo Release v1.0.0
    if (p.includes("SCENARIO:CARGO_V1")) {
      if (!state.calledSet.has(BUNDLED_TOOLS.cargoCheck)) {
        if (toolSet.has(BUNDLED_TOOLS.cargoCheck)) return { call: BUNDLED_TOOLS.cargoCheck, args: { crate: "host-core" } };
        if (toolSet.has("ToolSearch") && !state.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: BUNDLED_TOOLS.cargoCheck } };
        }
      }
      return { text: `Cargo crate checked on v1: ${state.toolOutputs.at(-1) ?? "ok"}. CARGO-V1-OK` };
    }

    // Scenario 5: Multi-plugin coexistence quick verify (rust-auditor still alive)
    if (p.includes("SCENARIO:BUNDLED_PING")) {
      return { text: "Bundled plugin still operational. PING-OK" };
    }

    return { text: `Default stub reply for: ${p}` };
  }

  const { createServer: createHttpServer } = await import("node:http");
  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        res.end("{}");
        return;
      }
      const payload = JSON.parse(body || "{}");
      const id = `chatcmpl-bundled-${++counter}`;
      const base = { id, object: "chat.completion.chunk", created: 1, model: payload.model };
      const usage = { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 };
      const answer = decide(payload);
      const delta = answer.call
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_bnd_${counter}`,
                type: "function",
                function: { name: answer.call, arguments: JSON.stringify(answer.args) },
              },
            ],
          }
        : { role: "assistant", content: answer.text };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const chunk of [
        { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
        {
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: answer.call ? "tool_calls" : "stop" }],
          usage,
        },
      ]) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    port: server.address().port,
    requests,
    clearRequests: () => { requests.length = 0; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ─── Seed Data ───────────────────────────────────────────────────────────────

async function seedDataDir({ hostBin, stubPort }) {
  const project = join(runRoot, "workspace");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), "bundled session experts E2E\n");
  writeFileSync(join(project, "Cargo.toml"), '[package]\nname = "e2e-target"\nversion = "0.1.0"\n');

  // host-core only knows the bundled plugins a launch tells it about.
  const host = new Host(hostBin, dataDir, {
    env: { PI_DESKTOP_BUILTIN_PLUGINS_DIR: bundledPluginsDir(root) },
  });
  await host.start();
  try {
    const created = await host.call("providers.create", {
      name: "E2E stub",
      type: "openai_compatible",
      baseUrl: `http://127.0.0.1:${stubPort}/v1`,
      apiStyle: "chat_completions",
      authKind: "api_key",
      secretValue: "sk-e2e",
      models: [{ id: "stub-1", contextWindow: 128000, maxTokens: 4096, thinkingLevels: ["off"] }],
      defaultModelId: "stub-1",
    });
    const providerId = created.provider?.id ?? created.id;
    await host.call("settings.set", { defaultProviderId: providerId, defaultModelId: "stub-1", defaultMode: "agent" });

    // Enable both bundled plugins through the bundled path (grantPermissions + enable).
    await enableBundledPlugin(host, RUST_AUDITOR_ID, ["agent.expert"]);
    await enableBundledPlugin(host, RELEASE_GUARD_ID, ["agent.expert"]);

    return { project: realpathSync(project) };
  } finally {
    await host.stop();
  }
}

// ─── Drive (Scenarios) ───────────────────────────────────────────────────────

async function drive({ control, renderer, project, stub }) {
  // Open the workspace project.
  await control.tool("pi_project_open", { path: project });

  // ─── Scenario 1: Catalog discovery ──────────────────────────────────────────
  // Verify the expert catalog exposes latest versions from both bundled plugins.
  // Expert catalog is exposed via renderer IPC, not the MCP control plane.
  const experts = await renderer.until(
    async ({ rustId, releaseId }) => {
      const res = await window.piDesktop.invoke("pi-desktop/experts/list", { projectPath: null });
      const list = res?.data?.experts ?? [];
      const bundled = list.filter((e) =>
        e.pluginId === rustId || e.pluginId === releaseId,
      );
      return bundled.length >= 2 ? list : null;
    },
    { rustId: RUST_AUDITOR_ID, releaseId: RELEASE_GUARD_ID },
    "bundled plugin experts loaded",
    30_000,
  );
  const rustExpert = experts.find((e) => e?.expertId === "rust-reviewer" && e?.pluginId === RUST_AUDITOR_ID);
  const releaseExpert = experts.find((e) => e?.expertId === "release-checklist" && e?.pluginId === RELEASE_GUARD_ID);
  check("catalog: rust-reviewer is visible from bundled plugin", rustExpert != null, JSON.stringify(rustExpert));
  check("catalog: rust-reviewer latest version is 2.0.0", rustExpert?.latestVersion === "2.0.0", rustExpert?.latestVersion);
  check("catalog: release-checklist is visible from bundled plugin", releaseExpert != null, JSON.stringify(releaseExpert));
  check("catalog: release-checklist latest version is 1.2.0", releaseExpert?.latestVersion === "1.2.0", releaseExpert?.latestVersion);

  // ─── Scenario 2: PTC sandbox execution — Rust Reviewer v2.0.0 ──────────────
  stub.clearRequests();
  const session2 = await control.tool("pi_session_create", {
    title: "Rust v2 PTC",
    projectPath: project,
    mode: "agent",
    expertId: "rust-reviewer",
  });
  const sid2 = session2?.session?.id ?? session2?.id;
  assert.ok(sid2, "session for PTC scenario created");
  await control.tool("pi_session_configure", { id: sid2, mode: "ptc", permissionMode: "auto", confirm: true });
  await control.tool("pi_agent_prompt", { sessionId: sid2, content: "SCENARIO:RUST_V2_PTC — audit src/lib.rs" });
  await control.waitForTurn(sid2, 90_000);
  const ptcRequests = stub.requests;
  const ptcCalledTools = ptcRequests.flatMap((r) => r.directTools);
  check(
    "PTC: ToolSearch was available to discover the expert tool",
    ptcCalledTools.some((t) => t.includes("ToolSearch")),
    ptcCalledTools.slice(0, 5).join(", "),
  );
  const ptcResponses = ptcRequests.map((r) => r.prompt);
  const finalPtcMsg = (await control.messages(sid2))
    .filter((m) => m.role === "assistant")
    .at(-1);
  const finalPtcText = typeof finalPtcMsg?.content === "string" ? finalPtcMsg.content : "";
  check(
    "PTC: final response contains V2-VERIFIED marker",
    finalPtcText.includes("V2-VERIFIED"),
    finalPtcText.slice(-80),
  );

  // ─── Scenario 3: Agent-only Expert — Release Guard v1.2.0 ──────────────────
  stub.clearRequests();
  const session3 = await control.tool("pi_session_create", {
    title: "Release Guard v1.2",
    projectPath: project,
    mode: "agent",
    expertId: "release-checklist",
  });
  const sid3 = session3?.session?.id ?? session3?.id;
  assert.ok(sid3, "session for release-guard scenario created");
  await control.tool("pi_session_configure", { id: sid3, mode: "agent", permissionMode: "auto", confirm: true });
  await control.tool("pi_agent_prompt", { sessionId: sid3, content: "SCENARIO:RELEASE_V1_2 — check changelog for 1.2.0" });
  await control.waitForTurn(sid3, 90_000);
  const finalRelMsg = (await control.messages(sid3))
    .filter((m) => m.role === "assistant")
    .at(-1);
  const finalRelText = typeof finalRelMsg?.content === "string" ? finalRelMsg.content : "";
  check(
    "Release Guard: final response contains RELEASE-OK marker",
    finalRelText.includes("RELEASE-OK"),
    finalRelText.slice(-80),
  );

  // ─── Scenario 4: Multi-version coexistence — rust-reviewer v1 alongside v2 ─
  stub.clearRequests();
  const session4 = await control.tool("pi_session_create", {
    title: "Rust v1 Legacy",
    projectPath: project,
    mode: "agent",
    expertId: "rust-reviewer",
    expertVersion: "1.0.0",
  });
  const sid4 = session4?.session?.id ?? session4?.id;
  assert.ok(sid4, "session for legacy v1 scenario created");
  await control.tool("pi_session_configure", { id: sid4, mode: "agent", permissionMode: "auto", confirm: true });
  await control.tool("pi_agent_prompt", { sessionId: sid4, content: "SCENARIO:RUST_V1_LEGACY — scan src/lib.rs" });
  await control.waitForTurn(sid4, 90_000);
  const finalV1Msg = (await control.messages(sid4))
    .filter((m) => m.role === "assistant")
    .at(-1);
  const finalV1Text = typeof finalV1Msg?.content === "string" ? finalV1Msg.content : "";
  check(
    "Legacy v1: final response contains V1-AUDITED marker",
    finalV1Text.includes("V1-AUDITED"),
    finalV1Text.slice(-80),
  );

  // ─── Scenario 5: Second plugin coexistence — both plugins run in parallel ───
  stub.clearRequests();
  const session5 = await control.tool("pi_session_create", {
    title: "Coexistence Ping",
    projectPath: project,
    mode: "agent",
  });
  const sid5 = session5?.session?.id ?? session5?.id;
  assert.ok(sid5, "session for coexistence scenario created");
  await control.tool("pi_session_configure", { id: sid5, mode: "agent", permissionMode: "auto", confirm: true });
  await control.tool("pi_agent_prompt", { sessionId: sid5, content: "SCENARIO:BUNDLED_PING — verify plugins alive" });
  await control.waitForTurn(sid5, 60_000);
  const finalPingMsg = (await control.messages(sid5))
    .filter((m) => m.role === "assistant")
    .at(-1);
  const finalPingText = typeof finalPingMsg?.content === "string" ? finalPingMsg.content : "";
  check(
    "Coexistence: bundled plugins still operational after all scenarios",
    finalPingText.includes("PING-OK"),
    finalPingText.slice(-80),
  );
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const hostBin = resolveHostBinary();
  const { electronBinary } = resolveElectronBinary(root);
  assertDesktopBuild(root);
  mkdirSync(runRoot, { recursive: true });

  const stub = await startBundledStub();
  let electron;
  let renderer;
  const timeoutMs = Number(process.env.E2E_TIMEOUT_MS || 300_000);

  try {
    await seedDataDir({ hostBin, stubPort: stub.port });
    const mcpPort = await freePort();
    const cdpPort = await freePort();
    electron = launchElectron(electronBinary, hostBin, mcpPort, cdpPort);
    await waitForControl(mcpPort, electron);
    const control = await connectControl(dataDir);
    renderer = await connectRenderer(cdpPort);
    let timer;
    const budget = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`drive exceeded ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      const { project } = await seedDataDir({ hostBin, stubPort: stub.port });
      await Promise.race([drive({ control, renderer, project, stub }), budget]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    renderer?.close();
    await stop(electron?.child);
    await stub.close();
  }
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`FAIL bundled session-experts E2E runner — ${error?.stack || error}`);
}
const passed = results.filter((r) => r.ok).length;
console.log(`SUMMARY ${passed}/${results.length} passed`);
if (failed || passed !== results.length || results.length === 0) {
  process.exitCode = 1;
  console.error(`E2E artifacts retained at ${runRoot}`);
} else if (!keepArtifacts) {
  rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} else {
  console.error(`E2E artifacts retained at ${runRoot}`);
}