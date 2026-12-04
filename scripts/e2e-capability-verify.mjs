#!/usr/bin/env node
/**
 * Ask a packaged build whether it can actually do what the capability ledger claims.
 *
 * The ledger in `docs/spec/01-product/03-capability-parity.md` records a capability as
 * delivered when a person can reach it and it does something. Unit tests prove the second
 * half in-process; they cannot prove that a *packaged* build, with its own asar, its own
 * host binary and its own kernel, exposes the first. This drives the installed artifact the
 * way a person does - the composer, the slash menu, the settings pages - and, when a model
 * is offered, one real turn whose side effects it then reads back.
 *
 *   node scripts/e2e-capability-verify.mjs --exe D:/Apps/Pi-next/Pi-Workspace.exe
 *   node scripts/e2e-capability-verify.mjs --exe ... --live \
 *     --base-url http://127.0.0.1:28787/v1 --model <model-id>
 *
 * `--live` sends one paid request through the endpoint you name, so it is opt-in: without it
 * the run only reads surfaces and makes no provider call. The build is started with its own
 * data directory and its own Chromium profile, and is stopped by pid at the end - a build the
 * user is working in is never touched.
 *
 * Exit code 0 means every check passed. `--json <path>` writes the same verdict as JSON.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const argument = (name, fallback = undefined) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const next = process.argv[index + 1];
  return next && !next.startsWith("--") ? next : true;
};
const has = (name) => process.argv.includes(`--${name}`);

const EXE = argument("exe");
if (typeof EXE !== "string") {
  console.error("usage: node scripts/e2e-capability-verify.mjs --exe <Pi-Workspace.exe> [--live --base-url URL --model ID] [--json out.json] [--keep]");
  process.exit(2);
}
const PORT = Number(argument("port", 9470));
const LIVE = has("live");
const BASE_URL = argument("base-url", process.env.PI_CAPABILITY_BASE_URL);
const MODEL = argument("model", process.env.PI_CAPABILITY_MODEL);
const API_KEY = argument("api-key", process.env.PI_CAPABILITY_API_KEY ?? "local-proxy");
const JSON_OUT = argument("json");
const KEEP = has("keep");
const TIMEOUT_MS = Number(argument("timeout", 120_000));

if (LIVE && (typeof BASE_URL !== "string" || typeof MODEL !== "string")) {
  console.error("--live needs --base-url and --model (or PI_CAPABILITY_BASE_URL / PI_CAPABILITY_MODEL)");
  process.exit(2);
}

const dataDir = mkdtempSync(join(tmpdir(), "pi-capability-data-"));
const profileDir = mkdtempSync(join(tmpdir(), "pi-capability-profile-"));
const checks = [];
const record = (id, title, ok, evidence) => {
  checks.push({ id, title, ok: Boolean(ok), evidence: String(evidence ?? "").slice(0, 600) });
  console.log(`${ok ? "PASS" : "FAIL"} [${id}] ${title}${evidence ? ` - ${String(evidence).slice(0, 200)}` : ""}`);
};

/** A CDP client over the global WebSocket, so this file needs no dependency. */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error(`cannot connect to ${url}`));
  });
  let next = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    const waiter = message.id && pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter(message);
  };
  return {
    send(method, params = {}) {
      const id = (next += 1);
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => {
        pending.set(id, (message) =>
          message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result),
        );
      });
    },
    close() {
      socket.close();
    },
  };
}

async function mainWindow(port, deadlineMs = 120_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null);
    if (response?.ok) {
      const targets = await response.json();
      const page = targets.find((target) => target.type === "page" && target.url.endsWith("index.html"));
      if (page) return page;
    }
    await delay(500);
  }
  throw new Error(`no renderer window on port ${port}`);
}

const child = spawn(EXE, [`--user-data-dir=${profileDir}`, `--remote-debugging-port=${PORT}`], {
  stdio: "ignore",
  env: { ...process.env, PI_DESKTOP_DATA_DIR: dataDir },
});
console.log(`launched ${EXE} (pid ${child.pid})`);
console.log(`  data: ${dataDir}`);

const stop = () => {
  if (process.platform === "win32") {
    spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
};

let cdp;
try {
  const page = await mainWindow(PORT);
  cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable").catch(() => {});

  const evaluate = async (body, awaitPromise = true) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression: `(async () => { ${body} })()`,
      awaitPromise,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? "evaluate threw");
    }
    return result.result.value;
  };
  const invoke = (channel, payload) =>
    evaluate(`
      const answer = await window.piDesktop.invoke(${JSON.stringify(channel)}, ${JSON.stringify(payload ?? {})});
      return (answer && typeof answer === "object" && "data" in answer) ? answer.data : answer;
    `);
  const waitFor = async (expression, label, timeoutMs = TIMEOUT_MS) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(`return Boolean(${expression});`)) return true;
      await delay(400);
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  // A fresh install opens on its onboarding, exactly as a person's first launch does.
  await waitFor("document.querySelector('.composer-input')", "the composer");
  await evaluate(`
    const dismiss = Array.from(document.querySelectorAll("button"))
      .find((button) => ["开始使用", "关闭", "跳过"].includes((button.innerText || "").trim()));
    if (dismiss) dismiss.click();
  `);
  await delay(1200);
  record("boot", "the packaged build renders its shell", true, page.url);

  // The composer's slash menu is the entry point for the built-in commands.
  await evaluate(`
    const input = document.querySelector(".composer-input");
    input.focus();
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  `);
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "/", code: "Slash", text: "/", unmodifiedText: "/",
    windowsVirtualKeyCode: 191, nativeVirtualKeyCode: 191,
  });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "/", code: "Slash", windowsVirtualKeyCode: 191, nativeVirtualKeyCode: 191,
  });
  await delay(1200);
  const menu = await evaluate(`
    const items = Array.from(document.querySelectorAll("[role=option], .slash-menu-item, .command-menu-item"));
    return { text: items.map((item) => (item.innerText || "").replace(/\\s+/g, " ").trim()).join("\\n") };
  `);
  const command = (name) => new RegExp(`(^|\\n)${name}(\\s|$)`, "m").test(menu.text ?? "");
  record("G1-rewind", "the slash menu offers /rewind", command("/rewind"), (menu.text ?? "").slice(0, 120));
  record("G6-btw", "the slash menu offers /btw and /recap", command("/btw") && command("/recap"), "");
  record("G14-pick", "the slash menu offers /pick", command("/pick"), "");
  record("G15-debug", "the slash menu offers /debug-mode", command("/debug-mode"), "");
  await evaluate(`
    const input = document.querySelector(".composer-input");
    const range = document.createRange();
    range.selectNodeContents(input);
    range.deleteContents();
  `);

  // Settings is where a person turns each of these on; read the page text per section.
  const settingsPages = await evaluate(`
    const opened = Array.from(document.querySelectorAll("button"))
      .find((button) => button.getAttribute("aria-label") === "设置");
    if (!opened) return { error: "no settings button" };
    opened.click();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const rows = Array.from(document.querySelectorAll(".settings-nav-item"));
    const pages = {};
    for (const row of rows) {
      const label = (row.innerText || "").trim();
      row.click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      pages[label] = document.body.innerText.replace(/\\s+/g, " ");
    }
    return { pages };
  `);
  const settingsText = Object.values(settingsPages.pages ?? {}).join("\n");
  const settingsHas = (needle) => settingsText.includes(needle);
  record("G2-sandbox", "Settings offers the tool sandbox", settingsHas("工具沙箱"), "");
  record("G3-review", "Settings offers the model approval review", settingsHas("代审"), "");
  record("G7-styles", "Settings offers output styles", settingsHas("输出风格"), "");
  record("G11-runs", "Settings offers workflow run records", settingsHas("工作流运行记录"), "");
  record("G18-formatter", "Settings offers format-after-edit", settingsHas("自动格式化"), "");
  record("G17-audit", "Settings offers the audit export", settingsHas("导出审计日志"), "");
  record("G15-modes", "Settings lists the built-in Debug mode", settingsHas("Debug"), "");

  if (LIVE) {
    const setup = await invoke("pi-desktop/providers/create", {
      name: "capability-verify", type: "openai-sdk", protocol: "openai",
      baseUrl: BASE_URL, secretValue: API_KEY, authKind: "api-key",
      models: [{ id: MODEL, alias: "verify" }], defaultModelId: MODEL,
    });
    const providerId = setup?.provider?.id;
    record("live-provider", "the build accepts a provider", Boolean(providerId), JSON.stringify(setup).slice(0, 160));
    if (providerId) {
      await invoke("pi-desktop/settings/set", {
        smartModeMainProviderId: providerId, smartModeMainModelId: MODEL,
        smartModeSubProviderId: providerId, smartModeSubModelId: MODEL,
        smartModeDelegateToSub: false,
      });
      const created = await invoke("pi-desktop/session/create", {
        mode: "agent", permissionMode: "auto", providerId, modelId: MODEL,
      });
      const sessionId = created?.session?.id;
      record("live-session", "a session binds that provider", Boolean(sessionId), String(sessionId));
      if (sessionId) {
        await invoke("pi-desktop/agent/prompt", {
          sessionId,
          content: "Run `echo capability-verify` with the Bash tool and quote its output. Do not delegate.",
        });
        let messages = [];
        for (let attempt = 0; attempt < 45; attempt += 1) {
          await delay(4000);
          const detail = await invoke("pi-desktop/session/get", { id: sessionId });
          messages = detail?.session?.messages ?? [];
          const answered = messages.some((message) => message.role === "assistant" && String(message.content ?? "").trim());
          if (answered || messages.some((message) => message.role === "tool")) break;
        }
        const transcript = JSON.stringify(messages);
        record("live-turn", "a real turn replies", messages.some((m) => m.role === "assistant" && String(m.content ?? "").trim()), messages.map((m) => m.role).join(" > "));
        record("G2-grants", "a contained tool call records what it could reach", /sandbox/i.test(transcript), (transcript.match(/sandbox[^,]{0,60}/) ?? ["(none)"])[0]);

        const checkpoints = await invoke("pi-desktop/agent/checkpoints", { sessionId });
        record("G1-checkpoints", "the turn left a checkpoint to rewind to", (checkpoints?.checkpoints ?? []).length > 0, JSON.stringify(checkpoints).slice(0, 160));

        const before = (await invoke("pi-desktop/session/get", { id: sessionId }))?.session?.messages?.length ?? 0;
        const side = await invoke("pi-desktop/agent/side-question", {
          sessionId, question: "Which command did I just ask you to run? One line.",
        });
        const answer = String(side?.text ?? "");
        record("G6-answer", "a side answer comes back on the session's own model", answer.trim().length > 0 && !answer.includes("PROVIDER_NOT_CONFIGURED"), answer.slice(0, 160));
        const after = (await invoke("pi-desktop/session/get", { id: sessionId }))?.session?.messages?.length ?? 0;
        record("G6-no-turn", "the side answer did not become a turn", before === after, `before=${before} after=${after}`);

        const cost = await invoke("pi-desktop/session/usageCost", { sessionId });
        record("G13-cost", "the turn was counted for cost", (cost?.requestCount ?? 0) > 0, JSON.stringify(cost).slice(0, 160));
      }
    }
  } else {
    console.log("SKIP live turn, side question and cost: pass --live with --base-url and --model");
  }

  cdp.close();
} catch (error) {
  record("run", "the verification finished", false, error?.message ?? String(error));
} finally {
  if (JSON_OUT) {
    const report = { exe: EXE, dataDir, live: LIVE, checks };
    writeFileSync(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`report: ${JSON_OUT}`);
  }
  stop();
  if (!KEEP) {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } else {
    console.log(`kept: ${dataDir} ${profileDir}`);
  }
  const passed = checks.filter((check) => check.ok).length;
  console.log(`\n${passed}/${checks.length} checks passed${LIVE ? " (live)" : ""}`);
  process.exit(checks.length > 0 && passed === checks.length ? 0 : 1);
}
