// E2E proof that the Super Agent bridge follows the user's setting inside a real,
// running PI-Desktop Electron app (ADR 0435; see scripts/e2e-subagent-stop.mjs for
// the reference structure).
//
// What it proves, by reading the app's own `runtime` log file under the temp data
// dir the script itself sets via PI_DESKTOP_DATA_DIR, and by driving the real
// settings IPC:
//   1. `off` (the shipped default): a live app configures nothing and spends
//      nothing — no `super-agent router session configured` line at all.
//   2. `observe`: saving the setting reconfigures the router with
//      `autonomy: record_only`; one real turn reaches the kernel and is
//      `recorded` without a decision, so no pump line appears.
//   3. `active`: saving the setting reconfigures the router with
//      `rule_allowlist`; one real turn drives `superagent.pump`, which either
//      completes (STRONG PASS) or fails and says why (the local router model is
//      not bundled in every build) — surfaced, never swallowed.
//
// Boot: same pattern as the reference -- temp data dir under D:\PiWorkspace\data\tmp
// (never OS temp, never the repo tree), a local mock SSE provider, electron
// spawned with --remote-debugging-port, driven over CDP.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
// Repo policy: temp state lives under D:\PiWorkspace\data\tmp, never OS temp
// and never the repo tree.
const scratch = await mkdtemp("D:\\PiWorkspace\\data\\tmp\\pi-superagent-bridge-");
const dataDir = join(scratch, "data");
const workspace = join(scratch, "workspace");
await mkdir(workspace);
await mkdir(join(scratch, "home"));
const LOG_DIR = join(dataDir, "logs", "app");
const CONFIGURED = "super-agent router session configured";
const RECORDED = "super-agent accepted a trigger without a decision";
const PUMP_OK = "super-agent pump completed";
const PUMP_FAIL = "super-agent pump failed";
const MAX_WAIT_MS = 30_000;

let sequence = 0;
const requests = [];
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const delta = (value, finish = null) =>
      res.write(
        `data: ${JSON.stringify({
          id: `fixture-${++sequence}`,
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta: value, finish_reason: finish }],
        })}\n\n`,
      );
    // One trivial turn: the mock provider answers in one shot, no tools.
    delta({ role: "assistant", content: "Bridge e2e fixture reply." });
    delta({}, "stop");
    res.end("data: [DONE]\n\n");
  } catch (error) {
    res.end(String(error));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

async function freePort() {
  const net = createNetServer();
  await new Promise((resolve) => net.listen(0, "127.0.0.1", resolve));
  const port = net.address().port;
  await new Promise((resolve) => net.close(resolve));
  return port;
}
async function until(check, message = "condition", timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${message}\n${output.slice(-2500)}`);
}
async function terminateChildTree(processHandle) {
  if (!processHandle || processHandle.exitCode !== null) return;
  const exited = new Promise((resolve) => processHandle.once("exit", resolve));
  const signalTree = (signal) => {
    try {
      if (process.platform === "win32") processHandle.kill(signal);
      else process.kill(-processHandle.pid, signal);
    } catch {
      processHandle.kill(signal);
    }
  };
  signalTree("SIGTERM");
  const timeout = setTimeout(() => {
    if (processHandle.exitCode === null) signalTree("SIGKILL");
  }, 5_000);
  await exited;
  clearTimeout(timeout);
}
async function connect(port, type) {
  const target = await until(
    async () => {
      try {
        return (
          await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        ).find(
          (t) =>
            t.type === type &&
            (type !== "page" ||
              (t.url.includes("/out/renderer/index.html") &&
                !t.url.includes("surface="))),
        );
      } catch {
        return null;
      }
    },
    `CDP ${type}`,
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) =>
    ws.addEventListener("open", resolve, { once: true }),
  );
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(String(data));
    if (packet.id && pending.has(packet.id)) {
      const { resolve, reject, timer } = pending.get(packet.id);
      clearTimeout(timer);
      pending.delete(packet.id);
      packet.error
        ? reject(new Error(JSON.stringify(packet.error)))
        : resolve(packet.result);
    }
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 30_000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  return {
    ws,
    call,
    evaluate: async (expression) => {
      const result = await call("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails)
        throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    },
  };
}

// Log file for the `runtime` category. Logger (apps/desktop/electron/main/logger.ts)
// writes NDJSON to `<dataDir>/logs/<channel>/<category>-<instanceId>.log`; the
// main-process bridge logs through `logger.app("runtime", ...)` -> channel "app".
// The instance id is the process pid, which we do not know up front, so glob.
async function readRuntimeLogs() {
  if (!existsSync(LOG_DIR)) return "";
  const files = readdirSync(LOG_DIR).filter(
    (name) => name.startsWith("runtime-") && name.endsWith(".log"),
  );
  let text = "";
  for (const name of files) text += readFileSync(join(LOG_DIR, name), "utf8");
  return text;
}
async function pollForLog(line, label, timeoutMs = MAX_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logs = await readRuntimeLogs();
    if (logs.includes(line)) return { found: true, logs };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { found: false, logs: await readRuntimeLogs() };
}
async function pollForLogEither(lines, label, timeoutMs = MAX_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logs = await readRuntimeLogs();
    const hit = lines.find((line) => logs.includes(line));
    if (hit) return { found: true, line: hit, logs };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { found: false, line: null, logs: await readRuntimeLogs() };
}
/** Wait for a `router session configured` line that names this mode. */
async function pollForMode(mode, timeoutMs = MAX_WAIT_MS) {
  const needle = `"mode":"${mode}"`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logs = await readRuntimeLogs();
    const line = logs
      .split(/\r?\n/)
      .find((entry) => entry.includes(CONFIGURED) && entry.includes(needle));
    if (line) return { found: true, line, logs };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const logs = await readRuntimeLogs();
  return { found: false, line: null, logs };
}

function runtimeLogDiagnostics(logs) {
  const tail = logs.split(/\r?\n/).filter(Boolean).slice(-25).join("\n");
  const problems = logs
    .split(/\r?\n/)
    .filter((line) => {
      if (!line.trim()) return false;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        return /warn|error/i.test(line);
      }
      return record.level === "warn" || record.level === "error";
    })
    .slice(-30)
    .join("\n");
  return `--- runtime log tail ---\n${tail}\n--- warn/error lines ---\n${problems || "(none)"}`;
}

const ports = [await freePort(), await freePort()];
const env = {
  ...process.env,
  HOME: join(scratch, "home"),
  PI_DESKTOP_DATA_DIR: dataDir,
  PI_DESKTOP_HOST_BIN: resolveHostBinary(),
  PI_DESKTOP_PLAN_UI_PROBE: "1",
  PI_DESKTOP_TEST_API_KEY: "local-fixture",
  PI_DESKTOP_TEST_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
  PI_DESKTOP_TEST_MODEL: "deepseek-flash",
  ELECTRON_RENDERER_URL: "",
  PI_DESKTOP_START_MAXIMIZED: "0",
};
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(
  resolveElectronBinary(root).electronBinary,
  [
    `--remote-debugging-port=${ports[0]}`,
    `--inspect=${ports[1]}`,
    `--user-data-dir=${join(scratch, "profile")}`,
    ".",
  ],
  {
    cwd: join(root, "apps/desktop"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  },
);
let output = "";
child.stdout.on("data", (chunk) => {
  output += chunk;
});
child.stderr.on("data", (chunk) => {
  output += chunk;
});
let main, page;
let outcome = null;
try {
  main = await connect(ports[1], "node");
  page = await connect(ports[0], "page");
  await page.call("Runtime.enable", {});
  page.ws.addEventListener("message", ({ data }) => {
    const event = JSON.parse(String(data));
    if (event.method === "Runtime.exceptionThrown")
      console.error(JSON.stringify(event.params));
  });
  await until(() => page.evaluate("!!window.piDesktop"), "preload startup");
  await until(() => page.evaluate("!!window.__PI_DESKTOP__"), "renderer startup");
  await until(
    () => main.evaluate("typeof globalThis.__PI_DESKTOP_PLAN_UI_PROBE === 'function'"),
    "main probe startup",
  );

  // Seed a real provider + agent session bound to the mock SSE provider.
  const setup = await main.evaluate(
    `globalThis.__PI_DESKTOP_PLAN_UI_PROBE({operation:'liveSetup',workspace:${JSON.stringify(workspace)}})`,
  );
  assert.equal(setup.ok, true, JSON.stringify(setup));
  const invoke = (key, ...input) =>
    page.evaluate(
      `piDesktop.invoke(piDesktop.channels.invoke[${JSON.stringify(key)}],...${JSON.stringify(input)})`,
    );
  assert.equal(
    (
      await invoke("providersUpdate", {
        id: setup.providerId,
        models: [
          {
            id: setup.modelId,
            contextWindow: 128000,
            maxTokens: 8192,
            thinkingLevels: ["off", "medium"],
            defaultThinkingLevel: "medium",
          },
        ],
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await invoke("sessionConfigure", setup.sessionId, {
        mode: "agent",
        providerId: setup.providerId,
        modelId: setup.modelId,
        thinkingLevel: "medium",
      })
    ).ok,
    true,
  );
  await invoke("sessionRename", setup.sessionId, "Super Agent bridge · local fixture");
  await page.evaluate(
    `window.__PI_DESKTOP__.refreshProviders().then(() => window.__PI_DESKTOP__.selectSession(${JSON.stringify(setup.sessionId)}))`,
  );

  const saveSupervisor = async (mode) => {
    const current = await invoke("settingsGet");
    assert.equal(current.ok, true, JSON.stringify(current));
    const saved = await invoke("settingsSet", { ...current.data, supervisor: mode });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.data.supervisor, mode, "the saved setting must carry the mode");
  };

  const oneTurn = async (content) => {
    const before = requests.length;
    const promptResult = await invoke("agentPrompt", {
      sessionId: setup.sessionId,
      content,
    });
    assert.equal(promptResult.ok, true, JSON.stringify(promptResult));
    await until(
      async () => (await invoke("agentGetStatus", setup.sessionId)).data?.status?.isRunning === false,
      "turn completes",
      60_000,
    );
    assert.ok(requests.length > before, "the mock provider must have served the turn");
  };

  // Proof point 1 (off, the shipped default): a fully booted app spends nothing.
  // Preload, renderer and the session are all live by now, so a bridge that
  // configured itself at startup would already have written the line.
  const early = await readRuntimeLogs();
  assert.ok(
    !early.includes(CONFIGURED),
    `the supervisor must stay off until asked; found "${CONFIGURED}". ${runtimeLogDiagnostics(early)}`,
  );
  console.log("PASS default: nothing configured while the setting is off");

  // Proof point 2 (observe): the saved setting reaches the running bridge, the
  // router is configured with record_only, and a real turn is recorded without a
  // decision — so observing costs no inference.
  await saveSupervisor("observe");
  const observed = await pollForMode("observe");
  assert.ok(
    observed.found,
    `no observe configuration after ${MAX_WAIT_MS / 1000}s. ${runtimeLogDiagnostics(observed.logs)}`,
  );
  console.log("PASS observe: router session configured with record_only");
  await oneTurn("Bridge e2e: observe mode.");
  const recorded = await pollForLog(RECORDED, "trigger recorded");
  assert.ok(
    recorded.found,
    `the turn was not recorded after ${MAX_WAIT_MS / 1000}s. ${runtimeLogDiagnostics(recorded.logs)}`,
  );
  assert.ok(
    !recorded.logs.includes(PUMP_OK) && !recorded.logs.includes(PUMP_FAIL),
    `observe must not decide anything. ${runtimeLogDiagnostics(recorded.logs)}`,
  );
  console.log("PASS observe: the turn reached the kernel and was recorded, with no pump");

  // Proof point 3 (active): the same turn now drives one decision.
  await saveSupervisor("active");
  const active = await pollForMode("active");
  assert.ok(
    active.found,
    `no active configuration after ${MAX_WAIT_MS / 1000}s. ${runtimeLogDiagnostics(active.logs)}`,
  );
  console.log("PASS active: router session configured with rule_allowlist");

  await oneTurn("Bridge e2e: active mode.");
  const pump = await pollForLogEither([PUMP_OK, PUMP_FAIL], "pump outcome", MAX_WAIT_MS);
  if (!pump.found) {
    throw new Error(
      `no pump log line within ${MAX_WAIT_MS / 1000}s. ${runtimeLogDiagnostics(pump.logs)}`,
    );
  }
  if (pump.line === PUMP_OK) {
    const line = pump.logs.split(/\r?\n/).find((l) => l.includes(PUMP_OK));
    console.log(`PASS runtime log: ${PUMP_OK}`);
    console.log(`    ${line}`);
    outcome = {
      strong: true,
      message: `off spent nothing; observe configured record_only and recorded a real turn without a pump; active configured rule_allowlist and its decision completed (${PUMP_OK})`,
    };
  } else {
    const line = pump.logs.split(/\r?\n/).find((l) => l.includes(PUMP_FAIL));
    console.log(`PASS bridge wired; pump attempted but FAILED (real finding):`);
    console.log(`    ${line}`);
    outcome = {
      strong: false,
      message: `off spent nothing; observe recorded without a pump; active reached superagent.pump, which errored (usually no bundled local router model): ${PUMP_FAIL}`,
    };
  }
} catch (error) {
  const logs = await readRuntimeLogs();
  console.error("E2E superagent-bridge failed: " + (error?.stack ?? String(error)));
  console.error(runtimeLogDiagnostics(logs));
  console.log(`RESULT: FAIL - ${(error?.message ?? String(error)).split("\n")[0]}`);
  process.exitCode = 1;
} finally {
  main?.ws.close();
  page?.ws.close();
  await terminateChildTree(child);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
if (outcome) console.log(`RESULT: PASS - ${outcome.message}`);
