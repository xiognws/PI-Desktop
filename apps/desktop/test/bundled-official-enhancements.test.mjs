import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const id = "pi.official-enhancements";
const pluginDir = fileURLToPath(new URL(`../resources/plugins/${id}/`, import.meta.url));
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));

function spawnProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  return {
    postMessage: (message) => { if (child.connected) child.send(message); },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

test("bundled Enhancements titles the first turn and keeps other features opt-in", { timeout: 20_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "pi-enhancements-"));
  const previousData = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dataDir;
  const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
  const manifest = JSON.parse(await readFile(join(pluginDir, "manifest.json"), "utf8"));
  const { promise: titleWritten, resolve: receiveTitle } = Promise.withResolvers();
  const completions = [];
  const contextReads = [];
  const transcriptReads = [];
  const suggestions = [];
  const invalidations = [];
  const runtime = new PluginRuntime({
    onPluginSettingsChanged: pluginId => invalidations.push(pluginId),
    hostEntry,
    spawnProcess,
    getActiveSession: () => ({ sessionId: "session-1", modelKey: "fixture/model" }),
    isPluginActiveInProject: (pluginId) => pluginId === id,
    suggestComposer: async (offer) => { suggestions.push(offer); return { shown: true }; },
    listModels: async () => [{ key: "fixture/model", isDefault: true }],
    complete: async (request) => {
      completions.push(request);
      return { text: completions.length === 1 ? "New generated title" : "Improved draft" };
    },
    session: {
      get: async (_id, { sessionId }) => ({ sessionId, projectPath: null }),
      getAutoTitleContext: async (_id, { sessionId }) => {
        contextReads.push(sessionId);
        return sessionId === "session-1"
          ? { expectedTitle: "First draft", userPrompt: "Review this draft", assistantReply: "Reviewed the draft" }
          : null;
      },
      setAutoTitle: async (pluginId, request) => {
        receiveTitle({ pluginId, ...request });
        return { updated: true };
      },
      listMessages: async (...args) => { transcriptReads.push(args); return { items: [] }; },
    },
  });
  t.after(async () => {
    try { await runtime.unload(id); }
    finally {
      if (previousData === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
      else process.env.PI_DESKTOP_DATA_DIR = previousData;
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  assert.equal(manifest.id, id);
  assert.equal(manifest.enabledByDefault, true);
  const load = () => runtime.loadFromPath(pluginDir, manifest.permissions);
  const invoke = (channel, payload) => runtime.invokePanelBridge(id, channel, payload);
  const turn = (sessionId, turnId) => runtime.broadcastEvent("session:turnEnded", [{ sessionId, turnId, reason: "completed" }]);
  const transform = () => runtime.runComposerTransform({ pluginId: id, id: "enhance", text: "Review draft" });
  await load();
  const { settings } = await invoke("enhancements.panelState");
  assert.equal(settings.titlesEnabled, true);
  assert.equal(settings.predictionsEnabled, false);
  assert.equal(settings.promptEnhancementEnabled, false);
  const providers = () => runtime.modelContextProviders(() => true, "sessionContext");
  assert.deepEqual(providers(), []);
  await assert.rejects(transform(), { code: "ENHANCEMENT_DISABLED" });
  assert.equal((await invoke("enhancements.testModel")).code, "ENHANCEMENT_DISABLED");
  assert.deepEqual(completions, []);

  turn("session-1", "turn-1");
  assert.deepEqual(await titleWritten, {
    pluginId: id, sessionId: "session-1", expectedTitle: "First draft", title: "New generated title",
  });
  assert.match(completions[0].messages[0].content, /Review this draft[\s\S]*Reviewed the draft/);
  assert.equal(completions[0].includeSessionContext, false);
  assert.equal(completions.length, 1);
  assert.deepEqual(transcriptReads, []);
  assert.deepEqual(suggestions, []);

  // Save explicit choices through the actual panel bridge and reload the process.
  const saved = await invoke("enhancements.saveSettings", { titlesEnabled: false, promptEnhancementEnabled: true });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  await runtime.unload(id);
  await load();
  const reloaded = (await invoke("enhancements.panelState")).settings;
  assert.equal(reloaded.titlesEnabled, false);
  assert.equal(reloaded.predictionsEnabled, false);
  assert.equal(reloaded.promptEnhancementEnabled, true);
  turn("session-1", "turn-2");
  assert.equal(await transform(), "Improved draft");
  assert.deepEqual(contextReads, ["session-1"]);
  assert.equal(completions.length, 2);
});

test("official enhancements rejects pseudo tool calls and tool JSON titles before truncation", async () => {
  const source = await readFile(join(pluginDir, "main.js"), "utf8");
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const runCase = async (completionText) => {
    const listeners = new Map();
    const writes = [];
    const pi = {
      plugin: { getSettings: async () => ({}), setSettings: async () => {} },
      events: {
        on: (name, callback) => listeners.set(name, callback),
        off: (name) => listeners.delete(name),
      },
      session: {
        getAutoTitleContext: async () => ({
          expectedTitle: "Fallback",
          userPrompt: "Fix the parser",
          assistantReply: "Updated the parser.",
        }),
        setAutoTitle: async (input) => {
          writes.push(input);
          return { updated: true };
        },
      },
      models: { list: async () => [{ key: "provider/default", isDefault: true }] },
      agent: { complete: async () => ({ text: completionText }) },
    };
    const module = { exports: {} };
    vm.runInNewContext(source, { pi, module, console, require: createRequire(join(pluginDir, "main.js")) });
    await module.exports.onLoad();
    listeners.get("session:turnEnded")?.({ sessionId: "one", turnId: "turn-1", reason: "completed" });
    await tick();
    module.exports.onUnload();
    return writes;
  };

  for (const sample of [
    '<tool call> {"name":"Skill","arguments":{"id":"alpha-skill"}}',
    '<tool call> {"name":"Skill","arguments":{"id":"a',
    'Let me invoke the skill:\n<tool call> {"name":"Skill","arguments":{"id":"alpha-skill"}}',
    '<tool_call>\n<function=Read>\n<parameter=path>src/main.ts</parameter>\n</function>\n</tool_call>',
    '<|DSML|function_calls><|DSML|invoke name="Skill"></|DSML|function_calls>',
    '{"name":"Skill","arguments":{"id":"very-long-skill-identifier-that-exceeds-48-characters"}}',
    '```json\n{"name":"Skill","arguments":{"id":"alpha-skill"}}\n```',
    '[{"name":"Read","input":{"path":"README.md"}}]',
    '{"type":"function","function":{"name":"Bash","arguments":"{\\"command\\":\\"ls\\"}"}}',
    '{"functionCall":{"name":"Read","args":{}}}',
    '{"function_call":{"name":"ls","arguments":"{}"}}',
    '{"name":"Skill","arguments":{"id":"a',
  ]) {
    const writes = await runCase(sample);
    assert.equal(writes.length, 0, `expected rejection for: ${sample}`);
  }

  for (const sample of [
    "Fix Skill tool call handling",
    "Debug <tool_call> title regression",
    "<ToolCallCard> rendering fix",
    "<tool call> format parser fix",
    "JSON tool schema validation",
  ]) {
    const writes = await runCase(sample);
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [{
      sessionId: "one",
      expectedTitle: "Fallback",
      title: sample,
    }]);
  }
});
