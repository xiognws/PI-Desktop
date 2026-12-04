import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/*
  The launch mark has one job: answer a double-click with the app's own icon while
  the shell is still starting, then fade out when the shell is on screen. These
  tests pin the two halves that can regress silently — the page is only the icon
  and nothing else, and the window closes on the shell's own signal rather than on
  a guessed delay.
*/

// ── Electron stub via module hooks (repo convention) ───────────────────────
const ELECTRON_EXPORTS = [
  "app", "BrowserWindow", "shell", "ipcMain", "net", "session", "Menu",
  "MenuItem", "nativeTheme", "screen", "nativeImage", "protocol",
];

const electronStubSource =
  ELECTRON_EXPORTS.map((n) => `export const ${n} = globalThis.__electronStub_${n};`).join(" ") + "\n";

/** A BrowserWindow that records what the module asked of it. */
class FakeBrowserWindow {
  static instances = [];
  constructor(options) {
    this.options = options;
    this.listeners = new Map();
    this.destroyed = false;
    this.visible = false;
    this.opacity = 1;
    this.calls = [];
    FakeBrowserWindow.instances.push(this);
  }
  once(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push({ listener, once: true });
    this.listeners.set(event, list);
    return this;
  }
  on(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push({ listener, once: false });
    this.listeners.set(event, list);
    return this;
  }
  removeListener(event, listener) {
    const list = this.listeners.get(event) ?? [];
    this.listeners.set(event, list.filter((entry) => entry.listener !== listener));
    return this;
  }
  emit(event) {
    for (const entry of [...(this.listeners.get(event) ?? [])]) {
      if (entry.once) this.removeListener(event, entry.listener);
      entry.listener();
    }
  }
  loadURL(url) {
    this.calls.push(["loadURL", url]);
    return Promise.resolve();
  }
  center() { this.calls.push(["center"]); }
  setOpacity(value) {
    this.opacity = value;
    this.calls.push(["setOpacity", value]);
  }
  show() { this.visible = true; this.calls.push(["show"]); this.emit("show"); }
  showInactive() { this.visible = true; this.calls.push(["showInactive"]); this.emit("show"); }
  isVisible() { return this.visible; }
  isDestroyed() { return this.destroyed; }
  destroy() {
    this.destroyed = true;
    this.calls.push(["destroy"]);
    this.emit("closed");
  }
}

const fakeImage = {
  isEmpty: () => false,
  resize: () => ({ toPNG: () => Buffer.from("png-bytes") }),
};

globalThis.__electronStub_BrowserWindow = FakeBrowserWindow;
globalThis.__electronStub_app = {
  isPackaged: false,
  getAppPath: () => join(here, "..", ".."),
  getLocale: () => "en-US",
  once: () => {},
  removeListener: () => {},
};
globalThis.__electronStub_nativeImage = { createFromPath: () => fakeImage };
globalThis.__electronStub_nativeTheme = { shouldUseDarkColors: true };
for (const name of ELECTRON_EXPORTS) {
  globalThis[`__electronStub_${name}`] ??= new Proxy(function () {}, {
    get: (_t, p) => (p === Symbol.hasInstance ? () => false : () => {}),
    construct: () => ({}),
  });
}

// `registerHooks` has no unregister: the stub stays for this file only.
registerHooks({
  resolve(specifier, _ctx, next) {
    if (specifier === "electron" || specifier.startsWith("electron/")) {
      return { url: "electron-stub:pi-desktop-test", shortCircuit: true };
    }
    return next(specifier, _ctx);
  },
  load(url, _ctx, next) {
    if (url === "electron-stub:pi-desktop-test") {
      return { format: "module", source: electronStubSource, shortCircuit: true };
    }
    return next(url, _ctx);
  },
});
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

const { startupLaunchIconHtml } = await import("../main/startup-splash-html.ts");
const { showStartupSplash, showStartupSplashOnce } = await import("../main/startup-splash.ts");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the launch page is the icon and nothing else", () => {
  const html = startupLaunchIconHtml("data:image/png;base64,cG5n", true);
  assert.match(html, /<img class="mark" src="data:image\/png;base64,cG5n"/);
  // No copy, no progress bar — those belonged to the window this replaced.
  assert.doesNotMatch(html, /Starting|tagline|class="track"|class="bar"/);
  // Transparent, so the window box is the icon rather than a card behind it.
  assert.match(html, /background: transparent;/);
  assert.match(html, /filter: drop-shadow/);
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)/);
  // Nothing to fetch: this page paints before any bundle or protocol exists.
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /src="(?!data:)/);
});

test("without an icon the mark is still a mark", () => {
  const html = startupLaunchIconHtml(null, true);
  assert.match(html, /class="mark mark-tile"/);
  assert.doesNotMatch(html, /<img/);
});

test("the mark is a transparent, unfocused, icon-sized window", () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  assert.equal(window.options.transparent, true);
  assert.equal(window.options.backgroundColor, "#00000000");
  assert.equal(window.options.hasShadow, false);
  assert.equal(window.options.show, false);
  assert.equal(window.options.frame, false);
  assert.equal(window.options.skipTaskbar, true);
  assert.equal(window.options.alwaysOnTop, true);
  assert.equal(window.options.focusable, false);
  assert.equal(window.options.width, window.options.height);
  assert.ok(window.options.width <= 160, "the window is the icon, not a panel");
  assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.equal(window.options.webPreferences.sandbox, true);
  const loaded = window.calls.find(([name]) => name === "loadURL");
  assert.match(loaded[1], /^data:text\/html;charset=utf-8,/);

  window.emit("ready-to-show");
  // Revealed without taking the foreground, and faded up from nothing.
  assert.ok(window.calls.some(([name]) => name === "showInactive"));
  assert.ok(!window.calls.some(([name]) => name === "show"));
  assert.equal(window.calls.find(([name]) => name === "setOpacity")[1], 0);
  splash.close();
});

test("the mark fades up on arrival and fades out before it is destroyed", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  window.emit("ready-to-show");
  await wait(240);
  assert.equal(window.opacity, 1, "fade-in finishes fully opaque");

  splash.close();
  assert.equal(window.destroyed, false, "close fades first");
  await wait(260);
  assert.equal(window.opacity, 0);
  assert.equal(window.destroyed, true);
});

test("the mark leaves when the shell is on screen, not when it is built", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  const shell = new FakeBrowserWindow({ show: false });
  splash.attachShell(shell);
  assert.equal(window.destroyed, false, "attaching must not close it");
  shell.show();
  await wait(260);
  assert.equal(window.destroyed, true);
});

test("an already visible shell closes the mark immediately", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  const shell = new FakeBrowserWindow({ show: false });
  shell.visible = true;
  splash.attachShell(shell);
  await wait(260);
  assert.equal(window.destroyed, true);
});

test("one process has one launch mark, whoever asks first", () => {
  FakeBrowserWindow.instances.length = 0;
  const first = showStartupSplashOnce({ title: "Pi-Workspace" });
  const second = showStartupSplashOnce({ title: "Pi-Workspace" });
  assert.equal(first, second);
  assert.equal(FakeBrowserWindow.instances.length, 1);
  first.close();
});
