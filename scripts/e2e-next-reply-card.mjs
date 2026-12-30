#!/usr/bin/env node
/**
 * Next-step card E2E (E2E-NEXT-REPLY-card-*).
 *
 * Runs the real app against a deterministic model stub so that one turn closes
 * with the fixed six-section summary, then drives the bundled `local.next-reply`
 * card through the renderer DOM: the plugin hands the summary's 下一步建议
 * section back to the model, which rewrites it into 1-2 options the card offers,
 * and a real mouse click must submit the clicked option as the user's message —
 * which the stub then receives as a prompt of its own.
 *
 * Prerequisites: built JS packages, the desktop bundle, Electron, and a
 * host-core binary (PI_DESKTOP_HOST_BIN overrides the lookup). The runner does
 * not build the repository.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { connectControl, connectRenderer } from "../apps/desktop/test/e2e/plugin-ui-slots/clients.mjs";
import { startStubModel } from "../apps/desktop/test/e2e/plugin-ui-slots/stub-model.mjs";
import { assertDesktopBuild, pluginWindowArgs, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { bundledPluginsDir, enableBundledPlugin } from "./e2e/bundled-plugins.mjs";

const root = repositoryRoot();
const configuredRoot = process.env.E2E_ROOT?.trim();
const runRoot = configuredRoot ? resolve(configuredRoot) : mkdtempSync(join(realpathSync(tmpdir()), "pi-next-reply-e2e-"));
const dataRoot = join(runRoot, "root");
const dataDir = join(dataRoot, "data");
const homeDir = join(runRoot, "home");

const keepArtifacts = process.env.E2E_KEEP_ARTIFACTS === "1";
const debug = process.env.DEBUG_E2E === "1";
const configuredTimeout = Number(process.env.E2E_TIMEOUT_MS || 240_000);
const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 240_000;

const FIRST_STEP = "在合并态复跑 `vitest run src/runtime.test.ts`";
const SECOND_STEP = "重启应用后点一次卡片按钮";
// The model rewrites the section into its own options; these differ from the
// section verbatim so the card proving it went through the model is real.
const SUMMARY_OPTIONS = ["把后台作业跑完并复跑测试", "点一下卡片确认发送"];
const SUMMARY_ANSWER = [
  "## 问题是什么",
  "让让路点不再写六段总结。",
  "",
  "## 结论",
  "已改为运行时门控。",
  "",
  "## 改动",
  "- packages/agent-runtime/src/runtime.ts",
  "",
  "## 验证",
  "- 596 passed",
  "",
  "## 风险与待定",
  "- 卡片渲染未验证",
  "",
  "## 下一步建议",
  `1. ${FIRST_STEP}`,
  `2. ${SECOND_STEP}`,
].join("\n");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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
 * The instance guard takes `<dataRoot>/runtime/leader.lock` from
 * `PI_DESKTOP_DATA_ROOT` (not from `PI_DESKTOP_DATA_DIR`), so an isolated data
 * directory alone still collides with the app the user has open. Both live
 * under this run's root, which no other instance owns.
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
  throw new Error(`MCP control plane not ready: ${last}`);
}

/** Provider row pointing at the stub, and the bundled plugin enabled. */
async function seed({ hostBin, stubPort }) {
  const project = join(runRoot, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), "next-step card E2E project\n");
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
    // A bundled plugin is a row host-core reconciles from the directory this
    // build ships: the same row a user enables in Settings. Turning it on that
    // way keeps the card on the ordinary bundled path, with no dev copy.
    await enableBundledPlugin(host, "local.next-reply", [
      "agent.complete",
      "composer.suggest",
      "models.list",
      "renderer.extension",
    ]);
    return { project: realpathSync(project) };
  } finally {
    await host.stop();
  }
}

async function drive({ control, renderer, project, seen }) {
  const until = renderer.until;
  await control.tool("pi_project_open", { path: project });
  const created = await control.tool("pi_session_create", { title: "next step card", projectPath: project, mode: "agent" });
  const sessionId = created?.session?.id ?? created?.id;
  assert.ok(sessionId, "the E2E session is created");
  await control.tool("pi_session_configure", { id: sessionId, mode: "agent", permissionMode: "auto", confirm: true });

  await control.tool("pi_agent_prompt", { sessionId, content: "给我一条下一步建议" });
  await control.waitForTurn(sessionId);
  const modelCallsAfterTurn = seen.value;

  // The runtime side: the turn closed with the summary, whose last section is
  // what the plugin takes over.
  const messages = await control.messages(sessionId);
  const answer = messages.filter((message) => message.role === "assistant").at(-1);
  const answerText = typeof answer?.content === "string" ? answer.content : JSON.stringify(answer?.content ?? "");
  check("the turn closed with a 下一步建议 section", answerText.includes("下一步建议"), answerText.slice(-120));
  check("the section carries both steps", answerText.includes(FIRST_STEP) && answerText.includes(SECOND_STEP));

  const card = await until(
    () => {
      const node = document.querySelector('[data-plugin="local.next-reply"]');
      if (!node) return null;
      const buttons = [...node.querySelectorAll("button")].map((button) => ({
        text: button.textContent.trim(),
        title: button.getAttribute("title") ?? "",
      }));
      return { text: node.textContent.trim(), buttons };
    },
    null,
    "the next-step card",
    30_000,
  );
  check("the card is titled as the suggested-next-reply card", card.text.startsWith("建议下一句"), card.text.slice(0, 60));
  const options = card.buttons.filter((button) => button.text !== "忽略");
  check(
    "the card offers the model-rewritten options, not the section verbatim",
    options.length === 2 && options[0].text === SUMMARY_OPTIONS[0] && options[1].text === SUMMARY_OPTIONS[1],
    JSON.stringify(options.map((option) => option.text)),
  );
  check(
    "the section steps are not shown as-is",
    !card.text.includes(FIRST_STEP) && !card.text.includes(SECOND_STEP),
    card.text.slice(0, 120),
  );
  check(
    "clicking an option is explained as sending it",
    options.every((option) => /直接发送/.test(option.title)),
    options.map((option) => option.title).join(" | "),
  );
  check(
    "the card spent a model call to summarise the section",
    seen.prompts.some((prompt) => prompt.includes("Rewrite that section")),
    `model calls: ${seen.value}, ${modelCallsAfterTurn} of them from the turn`,
  );

  // The card sits at the tail of the transcript, under the floating composer:
  // bring the step into the middle of the scrollport before the trusted click,
  // or its center is covered and the click is refused.
  await renderer.run((selector) => {
    document.querySelector(selector)?.scrollIntoView({ block: "center" });
    return true;
  }, '[data-plugin="local.next-reply"] button');
  await renderer.click('[data-plugin="local.next-reply"] button');

  // The click must reach the app as a real send: the transcript gains that user
  // message and the stub receives it as the next prompt.
  const sent = await (async () => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const transcript = await control.messages(sessionId);
      const userText = transcript
        .filter((message) => message.role === "user")
        .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
        .join("\n");
      if (userText.includes(SUMMARY_OPTIONS[0]) && seen.value >= 2) return true;
      await sleep(200);
    }
    return false;
  })();
  check("the clicked option is sent as the user's message", sent, `model calls: ${seen.value}`);

  const reachedModel = await (async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (seen.prompts.some((prompt) => prompt.includes(SUMMARY_OPTIONS[0]))) return true;
      await sleep(100);
    }
    return false;
  })();
  check("the model receives exactly the clicked option", reachedModel);
  await control.waitForTurn(sessionId);
  check("the follow-up turn settles", true);
}

async function main() {
  const hostBin = resolveHostBinary();
  const { electronBinary } = resolveElectronBinary(root);
  assertDesktopBuild(root);
  mkdirSync(runRoot, { recursive: true });

  const seen = {
    value: 0,
    prompts: [],
  };
  // One deterministic model: the first prompt closes with the six-section
  // summary, and the step the card submits afterwards is echoed back.
  const stub = await startStubModel((payload) => {
    const messages = payload.messages ?? [];
    const lastUser = messages.findLast((message) => message.role === "user");
    const text = typeof lastUser?.content === "string"
      ? lastUser.content
      : (lastUser?.content ?? []).map((part) => part.text ?? "").join("");
    seen.value += 1;
    seen.prompts.push(text);
    if (text.includes(FIRST_STEP) || text.includes(SUMMARY_OPTIONS[0])) return { text: "开始执行第一条。" };
    // The plugin hands the reply's own next-steps section back to the model and
    // asks it to rewrite it; answer with the summary options, not the section.
    if (text.includes("Rewrite that section")) return { text: SUMMARY_OPTIONS.join("\n") };
    return { text: SUMMARY_ANSWER };
  });

  let electron;
  let renderer;
  try {
    const { project } = await seed({ hostBin, stubPort: stub.port });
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
      await Promise.race([drive({ control, renderer, project, seen }), budget]);
    } finally {
      clearTimeout(timer);
      await renderer
        .screenshot()
        .then((data) => writeFileSync(join(runRoot, "final.png"), Buffer.from(data, "base64")))
        .catch(() => {});
    }
  } finally {
    renderer?.close();
    await stop(electron?.child);
    await stub.close();
  }
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`FAIL next-step card E2E runner — ${error?.stack || error}`);
}
const passed = results.filter((result) => result.ok).length;
console.log(`SUMMARY ${passed}/${results.length} passed`);
if (failed || passed !== results.length || results.length === 0) {
  process.exitCode = 1;
  console.error(`E2E artifacts retained at ${runRoot}`);
} else if (!keepArtifacts && !configuredRoot) {
  rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} else {
  console.error(`E2E artifacts retained at ${runRoot}`);
}
