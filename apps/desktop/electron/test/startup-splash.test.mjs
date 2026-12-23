import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/*
  The launch mark has one job: answer a double-click with the app's own icon while
  the shell is still starting, then get out of the way. Its first release was
  invisible on a real machine because the reveal waited for `ready-to-show` (not
  guaranteed for a transparent window) and the fade ran on the main thread, which
  the launch blocks. These tests pin the rules that fixed it.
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
    this.scripts = [];
    this.webContents = {
      once: (event, listener) => {
        this.webListeners ??= new Map();
        const list = this.webListeners.get(event) ?? [];
        list.push(listener);
        this.webListeners.set(event, list);
        return this;
      },
      executeJavaScript: (source) => {
        this.scripts.push(source);
        return Promise.resolve();
      },
    };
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
  emitWeb(event) {
    const listeners = this.webListeners?.get(event);
    if (!listeners) return;
    this.webListeners.delete(event);
    for (const listener of listeners) listener();
  }
  loadURL(url) {
    this.calls.push(["loadURL", url]);
    return Promise.resolve();
  }
  center() { this.calls.push(["center"]); }
  setAlwaysOnTop(value, level) { this.calls.push(["setAlwaysOnTop", value, level]); }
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
  assert.match(html, /background: transparent;/);
  // Both fades run in the page, not on the launch-blocked main thread.
  assert.match(html, /@keyframes appear \{ from \{ opacity: 0; \} to \{ opacity: 1; \} \}/);
  assert.match(html, /@keyframes launch \{/);
  // The breath loops between two equal endpoints; a start of 0 and an end of 1
  // snapped back to invisible once per cycle, which read as blinking.
  assert.match(html, /0%, 100% \{ opacity: 0\.62; \}/);
  assert.match(html, /50% \{ opacity: 1; \}/);
  assert.doesNotMatch(html, /0% \{ opacity: 0; \}/);
  assert.match(html, /:root\[data-leaving="true"\] \.mark \{/);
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
  // The constructor option alone did not stick on Windows; the show path has to
  // re-assert it or the covered page is reported hidden and never painted.
  assert.ok(
    window.calls.some(([name, value, level]) => name === "setAlwaysOnTop" && value === true && level === "screen-saver"),
    "the mark is put on top after it is shown",
  );
  splash?.close();
});

test("the mark appears even when no reveal event arrives", async () => {
  // `ready-to-show` is not guaranteed for a transparent window; the load event and
  // a short fallback both reveal, and opacity is set to fully on so the icon is
  // never waiting on a main-thread animation.
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  await wait(220);
  assert.ok(window.calls.some(([name]) => name === "showInactive"), "revealed without an event");
  assert.equal(window.opacity, 1);
  splash?.close();
});

test("every reveal event shows the window again so the renderer can present it", async () => {
  // A show that lands before the page exists does not reach the renderer on
  // Windows; the window renders nothing and claims to be hidden. The late
  // events are the ones that count, so they must not be treated as repeats.
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  const shows = () => window.calls.filter(([name]) => name === "showInactive").length;
  const initial = shows();
  assert.ok(initial >= 1, "the mark is shown as soon as it exists");
  window.emit("ready-to-show");
  window.emitWeb("did-finish-load");
  await wait(220);
  assert.equal(shows(), initial + 2, "ready-to-show and load both re-show");
  assert.equal(window.calls.filter(([name]) => name === "center").length, 1, "later shows do not move the mark");
  assert.equal(window.calls.at(-1)[0], "setAlwaysOnTop", "topmost is re-asserted after each show");
  splash?.close();
});

test("dismissal fades in the page, then destroys", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  await wait(220);
  splash?.close();
  assert.equal(window.destroyed, false, "close fades first");
  assert.ok(
    window.scripts.some((source) => source.includes("dataset.leaving")),
    "the page is told to fade the mark out",
  );
  await wait(240);
  assert.equal(window.destroyed, true);
});

test("the mark leaves when the shell is on screen, not when it is built", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  await wait(220);
  const shell = new FakeBrowserWindow({ show: false });
  splash?.attachShell(shell);
  assert.equal(window.destroyed, false, "attaching must not close it");
  shell.show();
  await wait(240);
  assert.equal(window.destroyed, true);
});

test("an already visible shell closes the mark immediately", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  await wait(220);
  const shell = new FakeBrowserWindow({ show: false });
  shell.visible = true;
  splash?.attachShell(shell);
  await wait(240);
  assert.equal(window.destroyed, true);
});

test("one process has one launch mark, whoever asks first", () => {
  FakeBrowserWindow.instances.length = 0;
  const first = showStartupSplashOnce({ title: "Pi-Workspace" });
  const second = showStartupSplashOnce({ title: "Pi-Workspace" });
  assert.equal(first, second);
  assert.equal(FakeBrowserWindow.instances.length, 1);
  first?.close();
});

test("the launch waits for a frame the page actually presented", async () => {
  // The first frame can only be produced while the main thread is free, and
  // importing the composition root takes that thread away. A timer guessed at
  // the wait and lost on a slower machine, which is an icon nobody sees.
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  const [window] = FakeBrowserWindow.instances;
  let painted = false;
  void splash.whenPainted().then(() => {
    painted = true;
  });
  await wait(20);
  assert.equal(painted, false, "nothing is on screen before the page loads");
  window.emitWeb("did-finish-load");
  await wait(20);
  assert.equal(painted, true);
  assert.ok(
    window.scripts.some((source) => source.includes("requestAnimationFrame")),
    "the wait asks the page for a presented frame, not for a delay",
  );
  splash?.close();
});

test("a page that never paints still releases the launch", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  // The module's own timers are unref'd, so nothing would keep this process
  // alive while the test waits for the ceiling to arrive.
  const keepAlive = setTimeout(() => {}, 10_000);
  const started = Date.now();
  await splash.whenPainted();
  assert.ok(Date.now() - started < 5_000, "the wait is bounded");
  clearTimeout(keepAlive);
  splash?.close();
});

test("closing the mark releases a launch waiting on its first frame", async () => {
  FakeBrowserWindow.instances.length = 0;
  const splash = showStartupSplash({ title: "Pi-Workspace" });
  splash?.close();
  await splash.whenPainted();
});
