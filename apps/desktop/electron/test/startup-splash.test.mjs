import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/*
  The launch surface has exactly one job: answer a double-click while the shell is
  still starting, then get out of the way. These tests pin the two halves that can
  regress silently — the page is self-contained, and the window closes when the
  shell is actually on screen rather than when it is merely constructed.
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

const { startupSplashHtml } = await import("../main/startup-splash-html.ts");
const { showStartupSplash } = await import("../main/startup-splash.ts");

const copy = {
  name: "Pi-Workspace",
  tagline: "Local AI coding partner",
  starting: "Starting Pi-Workspace…",
};

test("the launch page carries everything it needs inline", () => {
  const html = startupSplashHtml(copy, "data:image/png;base64,cG5n", true);
  assert.match(html, /Starting Pi-Workspace…/);
  assert.match(html, /Local AI coding partner/);
  assert.match(html, /<img class="mark" src="data:image\/png;base64,cG5n"/);
  assert.match(html, /class="track"/);
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)/);
  // Nothing to fetch: this page paints before any bundle or protocol exists.
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /src="(?!data:)/);
});

test("without an icon the mark is still a mark", () => {
  const html = startupSplashHtml(copy, null, true);
  assert.match(html, /class="mark mark-tile"/);
  assert.doesNotMatch(html, /<img/);
});

test("copy is escaped and the palette follows the system theme", () => {
  const dark = startupSplashHtml({ ...copy, name: '<b>&"x"' }, null, true);
  const light = startupSplashHtml(copy, null, false);
  assert.match(dark, /&lt;b&gt;&amp;&quot;x&quot;/);
  assert.doesNotMatch(dark, /<b>/);
  assert.match(dark, /background: #141416;/);
  assert.match(light, /background: #f6f6f7;/);
});

test("the splash is hidden, unfocused, and out of the taskbar", () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ copy });
  const [window] = FakeBrowserWindow.instances;
  assert.equal(window.options.show, false);
  assert.equal(window.options.frame, false);
  assert.equal(window.options.skipTaskbar, true);
  assert.equal(window.options.alwaysOnTop, true);
  assert.equal(window.options.focusable, false);
  assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.equal(window.options.webPreferences.sandbox, true);
  const loaded = window.calls.find(([name]) => name === "loadURL");
  assert.match(loaded[1], /^data:text\/html;charset=utf-8,/);
  assert.match(decodeURIComponent(loaded[1]), /Starting Pi-Workspace/);

  window.emit("ready-to-show");
  // Revealed without taking the foreground.
  assert.ok(window.calls.some(([name]) => name === "showInactive"));
  assert.ok(!window.calls.some(([name]) => name === "show"));
  splash.close();
  assert.equal(window.destroyed, true);
});

test("the splash leaves when the shell is on screen, not when it is built", () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ copy });
  const [window] = FakeBrowserWindow.instances;
  const shell = new FakeBrowserWindow({ show: false });
  splash.attachShell(shell);
  assert.equal(window.destroyed, false, "attaching must not close it");
  shell.show();
  assert.equal(window.destroyed, true);
});

test("an already visible shell closes the splash immediately", () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ copy });
  const [window] = FakeBrowserWindow.instances;
  const shell = new FakeBrowserWindow({ show: false });
  shell.visible = true;
  splash.attachShell(shell);
  assert.equal(window.destroyed, true);
});
