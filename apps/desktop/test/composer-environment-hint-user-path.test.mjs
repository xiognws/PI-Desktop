/**
 * The composer's bottom row keeps one height while the hint is resident, and
 * the switch moves the location between the left slot and the git side.
 *
 * Renders the real `ComposerEnvironmentBar` in an Electron window against the
 * real store, flips `settings.waitingHints`, and reads the rendered groups back:
 * with the switch on the hint owns the left slot and Local / project / branch
 * share the right; with it off the hint is gone and the location is back on
 * the left, the way the row looked before the hint moved into it.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = repositoryRoot();
const esbuild = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const build = buildToFile(esbuild);

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-workspace/i18n";
import { ComposerEnvironmentBar } from "../../apps/desktop/src/features/chat/composer/ComposerEnvironmentBar";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

window.piDesktop = {
  platform: "win32",
  on() { return () => {}; },
  invoke() { return Promise.resolve({ ok: true, data: null }); },
};

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

useAppStore.setState({
  workspace: { path: "/repo", name: "repo", branch: "main" },
  activeSessionId: "s1",
  sessions: [{ id: "s1", projectPath: "/repo" }],
  settings: { waitingHints: true },
  isRunning: false,
  agentStatuses: {},
  refreshProject: async () => {},
});

const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(ComposerEnvironmentBar)));

function row() {
  const bar = document.querySelector('[data-testid="composer-environment"]');
  if (!bar) throw new Error("environment row did not render");
  const groups = [...bar.children].map((group) => ({
    className: group.className,
    text: group.textContent.trim(),
    hint: !!group.querySelector(".composer-waiting-hint"),
  }));
  return { groups };
}

window.environmentRowProbe = async () => {
  const on = row();
  flushSync(() => useAppStore.setState({ settings: { waitingHints: false } }));
  const off = row();
  flushSync(() => useAppStore.setState({ settings: { waitingHints: true } }));
  const back = row();
  return { on, off, back };
};

const hintKey = () =>
  document.querySelector(".composer-waiting-hint-text")?.getAttribute("data-hint") ?? null;

window.hintRotationProbe = async () => {
  const first = hintKey();
  await new Promise((resolve) => setTimeout(resolve, 7000));
  return { first, later: hintKey() };
};
`;

test("the hint holds the row's left slot only while its switch is on", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-environment-row-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-workspace/i18n": join(root, "packages/i18n/src"),
        "@pi-workspace/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 240,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const probe = await win.webContents.executeJavaScript("window.environmentRowProbe()");
    const rotation = await win.webContents.executeJavaScript("window.hintRotationProbe()");
    process.stdout.write("ENVIRONMENT_ROW_PROBE " + JSON.stringify({ ...probe, rotation }) + "\\n", () => process.exit(0));
  } catch (error) { console.error("MAIN_ERR " + (error?.stack ?? error)); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, ["--no-sandbox", join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("ENVIRONMENT_ROW_PROBE "));
    assert.ok(line, output.slice(-6000));
    const { on, off, back } = JSON.parse(line.slice("ENVIRONMENT_ROW_PROBE ".length));

    // Switch on: hint on the left, location and branch together on the right.
    assert.equal(on.groups.length, 2, JSON.stringify(on));
    assert.match(on.groups[0].className, /composer-environment-hints/);
    assert.equal(on.groups[0].hint, true);
    assert.doesNotMatch(on.groups[0].text, /Local/);
    assert.match(on.groups[1].className, /composer-environment-right/);
    assert.match(on.groups[1].text, /Local/);
    assert.match(on.groups[1].text, /repo/);
    assert.match(on.groups[1].text, /main/);

    // Switch off: no hint, location back on the left, only the git half right.
    assert.equal(off.groups.length, 2, JSON.stringify(off));
    assert.equal(off.groups[0].hint, false);
    assert.equal(off.groups[1].hint, false);
    assert.match(off.groups[0].text, /Local/);
    assert.match(off.groups[0].text, /repo/);
    assert.doesNotMatch(off.groups[1].text, /Local/);
    assert.match(off.groups[1].text, /main/);

    const { rotation } = JSON.parse(line.slice("ENVIRONMENT_ROW_PROBE ".length));

    // Turning it back on returns to the first state, so the slot follows the
    // setting in both directions.
    assert.deepEqual(back.groups.map((g) => g.hint), on.groups.map((g) => g.hint));

    // The line keeps moving while it is shown: no wait is underway here, yet
    // seven seconds later the visible hint is a different one.
    assert.ok(rotation.first, JSON.stringify(rotation));
    assert.ok(rotation.later, JSON.stringify(rotation));
    assert.notEqual(rotation.later, rotation.first, JSON.stringify(rotation));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
