#!/usr/bin/env node
/**
 * Host-served workbench check — runs the real Electron binary against the built
 * UI bundle and the real `autotest://` handler (ADR 0491).
 *
 * `scripts/autotest-ui-check.mjs` drives the pages over the engine's HTTP origin,
 * which is still the fallback path. This one covers the path the app actually
 * takes: pages loaded from `autotest://app/`, `/api/…` forwarded by main to a
 * loopback engine, the preload bridge, `history.pushState` on the custom origin,
 * and a deep link whose query string survives a real page load.
 *
 *   node scripts/autotest-host-ui-check.mjs
 *
 * Needs the UI bundle (`services/autotest/ui/dist`) and the Electron binary in
 * `apps/desktop/node_modules`; both are part of a normal checkout after a build.
 * Nothing here touches the user's data directory: the engine is a stub on an
 * ephemeral loopback port and the profile is a temporary directory.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UI_DIST = join(REPO, "services", "autotest", "ui", "dist");
const requireFromRepo = createRequire(join(REPO, "package.json"));
const requireFromDesktop = createRequire(join(REPO, "apps", "desktop", "package.json"));

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(JSON.stringify({ check: name, ok: Boolean(ok), detail }));
}

function fail(message) {
  console.error(`HOST UI CHECK FAILED: ${message}`);
  process.exit(1);
}

async function bundle(workDir) {
  const esbuild = requireFromRepo("esbuild");
  const jobs = [
    {
      entryPoints: [join(REPO, "apps", "desktop", "electron", "autotest", "ui-protocol.ts")],
      format: "esm",
      external: [],
      outfile: join(workDir, "ui-protocol.mjs"),
    },
    {
      entryPoints: [join(REPO, "apps", "desktop", "electron", "preload", "autotest.ts")],
      format: "cjs",
      external: ["electron"],
      outfile: join(workDir, "preload.cjs"),
    },
  ];
  for (const job of jobs) {
    // In-memory output written by this process: on managed hosts the esbuild
    // child is refused write access (see apps/desktop/test/helpers/esbuild-to-file.mjs).
    const result = await esbuild.build({
      entryPoints: job.entryPoints,
      bundle: true,
      platform: "node",
      format: job.format,
      external: job.external,
      write: false,
      logLevel: "warning",
    });
    for (const file of result.outputFiles) {
      writeFileSync(job.outfile, file.contents);
    }
  }
}

const HARNESS_MAIN = `
import { app, BrowserWindow, ipcMain, protocol } from "electron";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { AUTOTEST_UI_SCHEME_PRIVILEGES, createUiRequestHandler } from "./ui-protocol.mjs";

protocol.registerSchemesAsPrivileged([AUTOTEST_UI_SCHEME_PRIVILEGES]);

const UI_ROOT = process.env.AUTOTEST_HOST_UI_ROOT;
const PRELOAD = process.env.AUTOTEST_HOST_PRELOAD;
const OUT = process.env.AUTOTEST_HOST_OUT;
const seen = [];
const consoleMessages = [];

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

const engine = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    seen.push({
      method: req.method,
      url: req.url,
      contentType: req.headers["content-type"] ?? null,
      cookie: req.headers.cookie ?? null,
      body,
    });
    if (req.url === "/api/health") return json(res, 200, { status: "ok", version: "0.0.0-host-check" });
    if (req.url === "/api/projects") return json(res, 200, { projects: [{ id: "p1", name: "Host check project" }] });
    if (req.url.startsWith("/api/projects/p1/case-stats")) return json(res, 200, { case_count: 3, execution_count: 1 });
    if (req.url.startsWith("/api/projects/p1/workflow/bugs")) return json(res, 200, { bugs: [], total: 0 });
    if (req.url === "/api/echo") return json(res, 201, { echoed: body, contentType: req.headers["content-type"] ?? null });
    return json(res, 404, { error: "not found", path: req.url });
  });
});

ipcMain.handle("nubo-desktop/autotest/insertContext", (_event, text) => ({ ok: true, text }));

async function run() {
  await new Promise((done) => engine.listen(0, "127.0.0.1", done));
  const port = engine.address().port;
  protocol.handle(
    "autotest",
    createUiRequestHandler({
      resolveRoot: () => UI_ROOT,
      resolveApiBase: () => "http://127.0.0.1:" + port,
    }),
  );
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
  });
  win.webContents.on("console-message", (event) => {
    const message = typeof event === "object" && event && "message" in event ? event.message : String(event);
    consoleMessages.push(String(message).slice(0, 200));
  });

  await win.loadURL("autotest://app/");
  const home = await win.webContents.executeJavaScript(\`(async () => {
    const health = await fetch('/api/health').then((r) => r.json());
    const echoResponse = await fetch('/api/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 1 }),
    });
    const echo = { status: echoResponse.status, body: await echoResponse.json() };
    const missingAsset = (await fetch('/assets/does-not-exist.js')).status;
    const bridge = typeof window.autotestHost;
    const bridgeCall = window.autotestHost ? await window.autotestHost.insertContext('host check') : null;
    await new Promise((done) => setTimeout(done, 300));
    const text = document.body.innerText.replace(/\\s+/g, ' ').slice(0, 1200);
    const pushed = (() => {
      try {
        history.pushState({}, '', '/project/p1/pipeline');
        return { ok: true, pathname: location.pathname, protocol: location.protocol, origin: String(location.origin) };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    })();
    const cardText = [...document.querySelectorAll('p.truncate')].map((node) => node.textContent);
    return { health, echo, missingAsset, bridge, bridgeCall, pushed, text, cardText };
  })()\`);

  await win.loadURL("autotest://app/project/p1/bugs?status=open");
  const deepLink = await win.webContents.executeJavaScript(\`(async () => {
    await new Promise((done) => setTimeout(done, 600));
    return {
      pathname: location.pathname,
      search: location.search,
      text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 1200),
    };
  })()\`);

  return { home, deepLink, seen, consoleMessages };
}

app
  .whenReady()
  .then(run)
  .then((report) => {
    writeFileSync(OUT, JSON.stringify(report, null, 2));
    engine.close();
    app.exit(0);
  })
  .catch((error) => {
    writeFileSync(OUT, JSON.stringify({ error: String(error && error.stack ? error.stack : error) }, null, 2));
    engine.close();
    app.exit(1);
  });

setTimeout(() => {
  writeFileSync(OUT, JSON.stringify({ error: "timeout" }));
  app.exit(2);
}, 60000);
`;

async function main() {
  if (!existsSync(join(UI_DIST, "index.html"))) {
    fail(`missing UI bundle at ${UI_DIST} — run the autotest-ui build step first`);
  }
  const electronPath = requireFromDesktop("electron");
  if (typeof electronPath !== "string" || !existsSync(electronPath)) {
    fail(`electron binary not found (${String(electronPath)})`);
  }

  const workDir = mkdtempSync(join(tmpdir(), "autotest-host-ui-"));
  try {
    await bundle(workDir);
    writeFileSync(join(workDir, "main.mjs"), HARNESS_MAIN);
    const out = join(workDir, "result.json");
    const profile = join(workDir, "profile");
    mkdirSync(profile, { recursive: true });

    const run = spawnSync(
      electronPath,
      ["--no-sandbox", "--disable-gpu", join(workDir, "main.mjs"), `--user-data-dir=${profile}`],
      {
        cwd: workDir,
        timeout: 90_000,
        env: {
          ...process.env,
          AUTOTEST_HOST_UI_ROOT: UI_DIST,
          AUTOTEST_HOST_PRELOAD: join(workDir, "preload.cjs"),
          AUTOTEST_HOST_OUT: out,
        },
        stdio: "ignore",
      },
    );
    if (!existsSync(out)) {
      fail(`electron exited ${run.status} without a result (${run.error?.message ?? "no error reported"})`);
    }
    const report = JSON.parse(readFileSync(out, "utf8"));
    if (report.error) fail(report.error);

    const { home, deepLink, seen } = report;
    // innerText inserts a space between inline boxes; compare with whitespace gone.
    const compact = (value) => String(value).replace(/\s+/g, "");
    check("origin_is_autotest_app", home.pushed.origin === "autotest://app", home.pushed.origin);
    check("history_push_state_works", home.pushed.ok === true && home.pushed.pathname === "/project/p1/pipeline", JSON.stringify(home.pushed));
    check("health_forwarded", home.health.status === "ok", JSON.stringify(home.health));
    check(
      "post_body_forwarded",
      home.echo.status === 201 &&
        home.echo.body.echoed === JSON.stringify({ x: 1 }) &&
        home.echo.body.contentType === "application/json",
      JSON.stringify(home.echo),
    );
    check("missing_asset_is_404", home.missingAsset === 404, String(home.missingAsset));
    check(
      "preload_bridge_works",
      home.bridge === "object" && home.bridgeCall?.ok === true && home.bridgeCall?.text === "host check",
      JSON.stringify({ bridge: home.bridge, bridgeCall: home.bridgeCall }),
    );
    check("page_rendered_from_forwarded_api", compact(JSON.stringify(home.cardText ?? [])).includes("Hostcheckproject"), JSON.stringify(home.cardText));
    check(
      "deep_link_keeps_path_and_query",
      deepLink.pathname === "/project/p1/bugs" && deepLink.search === "?status=open",
      `${deepLink.pathname}${deepLink.search}`,
    );
    check("deep_link_renders_its_view", compact(deepLink.text).includes("缺陷"), deepLink.text.slice(0, 120));
    check("no_cookie_reaches_the_engine", seen.every((entry) => entry.cookie === null), JSON.stringify(seen.filter((e) => e.cookie)));
    check(
      "query_reaches_the_engine",
      seen.some((entry) => entry.url === "/api/projects/p1/workflow/bugs?status=open&limit=200"),
      seen.map((entry) => entry.url).join(" "),
    );

    const failures = checks.filter((entry) => !entry.ok);
    if (failures.length > 0) {
      console.error(`HOST UI CHECK FAILED (${failures.length} of ${checks.length} checks)`);
      process.exit(1);
    }
    console.log(`HOST UI CHECK OK (${checks.length} checks)`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => fail(error?.stack ?? String(error)));
