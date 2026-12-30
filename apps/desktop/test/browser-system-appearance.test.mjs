import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

/** Function bodies of one module, for a harness that stubs every dependency. */
function readFunctionSource(path, names) {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const fragments = [];
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && names.has(node.name?.text)) {
      fragments.push(node.getText(ast).replace(/^export\s+/, ""));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return fragments.join("\n");
}

function harness() {
  const source = readFileSync(new URL("../electron/main/bootstrap/app-lifecycle.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("lifecycle.ts", source, ts.ScriptTarget.Latest, true);
  const names = new Set(["applyNativeThemeSource", "applyAppThemePreference", "resolveAppearance", "broadcastAppearance", "refreshSystemAppearance"]);
  const fragments = [];
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && names.has(node.name?.text)) fragments.push(node.getText(ast));
    if (ts.isExpressionStatement(node) && /^(nativeTheme\.on\("updated"|app\.once\("will-quit")/.test(node.getText(ast))) fragments.push(node.getText(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast);
  // `resolveAppearance` delegates its payload rules to this pure module, so the
  // harness supplies its function the same way it supplies the lifecycle's.
  const payloadSource = readFunctionSource(
    "../electron/main/plugin-appearance.ts",
    new Set(["resolvePluginAppearance"]),
  );
  const autotestPushes = [];
  const nativeTheme = new EventEmitter();
  nativeTheme.themeSource = "system";
  nativeTheme.systemDark = false;
  Object.defineProperty(nativeTheme, "shouldUseDarkColors", { get: () => nativeTheme.themeSource === "dark" || (nativeTheme.themeSource === "system" && nativeTheme.systemDark) });
  const app = new EventEmitter();
  const state = { appThemePreference: "system", pluginPanelTheme: "light", updaterLocale: "en", fontScale: 1, broadcastAppearanceSignature: "" };
  const events = [];
  const elements = new Map();
  const root = { dataset: {} };
  const callbacks = new Map();
  const html = readFileSync(new URL("../resources/plugins/pi.browser/views/browser.html", import.meta.url), "utf8");
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { documentElement: root, getElementById(id) {
      if (!elements.has(id)) elements.set(id, { addEventListener() {}, setAttribute() {}, getBoundingClientRect: () => ({ x: 0, y: 36, width: 400, height: 300 }) });
      return elements.get(id);
    } },
    window: { pluginBridge: { on: (name, fn) => callbacks.set(name, fn), invoke: async () => null }, matchMedia: () => ({ matches: !nativeTheme.shouldUseDarkColors }), addEventListener() {} },
    navigator: { language: "en" }, ResizeObserver: class { observe() {} },
  });
  const context = {
    nativeTheme, app, appearanceState: state, appState: state,
    isThemeColorScheme: value => value === "light" || value === "dark",
    plugins: { getThemes: () => [], broadcastEvent() {} },
    broadcastPluginPanelEvent: (name, value) => { events.push({ name, value }); callbacks.get(name)?.(value); },
    // The lifecycle pushes the resolved theme into the AutoTest surface through
    // this one injected callback. Supply it explicitly, so an appearance change
    // records the push instead of failing on an undefined binding.
    applyAutotestSurfaceTheme: (source) => { autotestPushes.push(source); },
    process: { platform: "linux" }, windowState: {}, state: {}, logger: { app() {} },
  };
  const code = ts.transpileModule(payloadSource + "\n" + fragments.join("\n") + "\nglobalThis.apply=applyAppThemePreference;", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(code, context);
  return { nativeTheme, app, root, apply: context.apply, state, events, autotestPushes };
}

test("open Browser chrome follows OS light/dark changes without another settings write", async () => {
  const h = harness();
  await new Promise(setImmediate);
  h.apply("system");
  assert.equal(h.root.dataset.base, "light");
  // The push plugins mirror carries the host's type scale, not just the palette.
  const pushed = h.events.filter((event) => event.name === "appearance:changed").at(-1);
  assert.equal(pushed.value.fontScale, 1);
  assert.equal(pushed.value.locale, "en");
  for (const dark of [true, false]) {
    h.nativeTheme.systemDark = dark;
    h.nativeTheme.emit("updated");
    assert.equal(h.root.dataset.base, dark ? "dark" : "light");
    assert.equal(h.state.pluginPanelTheme, dark ? "dark" : "light");
  }
});

test("OS appearance changes preserve an explicit app palette", async () => {
  const h = harness();
  await new Promise(setImmediate);
  h.apply("dark");
  h.nativeTheme.emit("updated");
  assert.equal(h.root.dataset.base, "dark");
});

test("every appearance change pushes the resolved theme to the AutoTest surface once", async () => {
  const h = harness();
  await new Promise(setImmediate);
  h.apply("dark");
  // One push per appearance change, carrying what the surface needs to resolve
  // the palette: the preference, the OS scheme behind `system`, and the plugin
  // themes. A push that fires twice, or drops a field, desynchronises the two
  // surfaces from the client.
  assert.equal(h.autotestPushes.length, 1);
  assert.equal(h.autotestPushes[0].preference, "dark");
  assert.equal(typeof h.autotestPushes[0].systemDark, "boolean");
  assert.ok(Array.isArray(h.autotestPushes[0].pluginThemes));
});

test("a system appearance change pushes the OS-derived scheme once", async () => {
  const h = harness();
  await new Promise(setImmediate);
  h.apply("system");
  assert.equal(h.autotestPushes.length, 1);
  // Under `system` the surface resolves the palette from the OS scheme, so an
  // OS change has to reach it too -- and exactly once.
  h.nativeTheme.systemDark = true;
  h.nativeTheme.emit("updated");
  assert.equal(h.autotestPushes.length, 2);
  assert.equal(h.autotestPushes.at(-1).preference, "system");
  assert.equal(h.autotestPushes.at(-1).systemDark, true);
});

test("application shutdown removes its native appearance listener", () => {
  const h = harness();
  assert.equal(h.nativeTheme.listenerCount("updated"), 1);
  h.app.emit("will-quit");
  assert.equal(h.nativeTheme.listenerCount("updated"), 0);
});
