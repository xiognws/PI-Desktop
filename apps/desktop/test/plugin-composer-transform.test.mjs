import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), "pi-composer-transform-data-"));
process.env.PI_DESKTOP_DATA_DIR = dataDir;
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function writePlugin({ id, permissions, contributes, main }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-composer-transform-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      contributes,
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

function makeRuntime(t, services = {}) {
  const audits = [];
  const toasts = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getLocale: () => "zh-CN",
    showToast: (message) => toasts.push(message),
    audit: (entry) => audits.push(entry),
    ...services,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  return { runtime, audits, toasts };
}

const transformContrib = [
  {
    id: "enhance",
    title: { en: "Enhance prompt", "zh-CN": "增强提示词" },
    undoTitle: { en: "Undo", "zh-CN": "撤销" },
  },
];

test("declared Composer action runs in the plugin process with only draft input", async (t) => {
  const { runtime, audits } = makeRuntime(t);
  const dir = writePlugin({
    id: "demo.composer",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: transformContrib },
    main: `module.exports = {
      onComposerTransform: async (input) => Object.keys(input).sort().join(",") + "|" + input.text + "|" + input.modelKey,
    };`,
  });

  await runtime.loadFromPath(dir);

  assert.deepEqual(runtime.getComposerTransforms("demo.composer"), [
    {
      pluginId: "demo.composer",
      pluginName: "demo.composer",
      id: "enhance",
      title: "增强提示词",
      undoTitle: "撤销",
    },
  ]);
  assert.equal(
    await runtime.runComposerTransform({
      pluginId: "demo.composer",
      id: "enhance",
      text: "draft text",
      modelKey: "provider/model",
    }),
    "id,modelKey,text|draft text|provider/model",
  );
  assert.equal(audits.some((entry) => entry.api === "composer.transform" && entry.ok), true);
});

test("keeps one action when two plugins contribute the same title", async (t) => {
  const { runtime } = makeRuntime(t);
  const first = writePlugin({
    id: "demo.enhance-a",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: transformContrib },
    main: "module.exports = { onComposerTransform: (input) => input.text };",
  });
  const second = writePlugin({
    id: "demo.enhance-b",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: transformContrib },
    main: "module.exports = { onComposerTransform: (input) => input.text };",
  });

  await runtime.loadFromPath(first);
  await runtime.loadFromPath(second);

  const transforms = runtime.getComposerTransforms();
  assert.equal(transforms.length, 1);
  assert.equal(transforms[0].pluginId, "demo.enhance-a");
  assert.equal(transforms[0].title, "增强提示词");
});

test("transform invocation requires a grant and rejects undeclared action ids", async (t) => {
  const { runtime } = makeRuntime(t);
  const dir = writePlugin({
    id: "demo.denied-transform",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: transformContrib },
    main: `module.exports = { onComposerTransform: (input) => input.text };`,
  });
  await runtime.loadFromPath(dir, []);

  assert.deepEqual(runtime.getComposerTransforms("demo.denied-transform"), []);
  await assert.rejects(
    runtime.runComposerTransform({ pluginId: "demo.denied-transform", id: "enhance", text: "draft" }),
    { code: "PERMISSION_DENIED" },
  );
  await runtime.loadFromPath(dir, ["composer.transform"]);
  assert.equal(runtime.getComposerTransforms("demo.denied-transform").length, 1);
  await assert.rejects(
    runtime.runComposerTransform({ pluginId: "demo.denied-transform", id: "other", text: "draft" }),
    { code: "NOT_FOUND" },
  );
});

test("collapses a duplicate transform id registered by a second plugin", async (t) => {
  // pi.official-enhancements ships id "enhance" with exactly this title pair
  // (apps/desktop/resources/plugins/pi.official-enhancements/manifest.json).
  // A manually installed plugin can still register the same id plus title
  // after it. The host dedupes on the resolved localized title, so the
  // Composer must receive exactly one action.
  const official = writePlugin({
    id: "pi.official-enhancements",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: transformContrib },
    main: "module.exports = { onComposerTransform: (input) => 'official:' + input.text };",
  });
  const duplicate = writePlugin({
    id: "demo.duplicate-transform",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: transformContrib },
    main: "module.exports = { onComposerTransform: (input) => 'duplicate:' + input.text };",
  });
  const { runtime } = makeRuntime(t);

  await runtime.loadFromPath(official);
  await runtime.loadFromPath(duplicate);

  const transforms = runtime.getComposerTransforms();
  assert.equal(transforms.length, 1);
  assert.deepEqual(transforms, [{
    pluginId: "pi.official-enhancements",
    pluginName: "pi.official-enhancements",
    id: "enhance",
    title: "增强提示词",
    undoTitle: "撤销",
  }]);
  assert.equal(
    await runtime.runComposerTransform({
      pluginId: "pi.official-enhancements",
      id: "enhance",
      text: "draft",
      modelKey: "provider/model",
    }),
    "official:draft",
  );
});

test("keeps a different plugin's same-id transform when the resolved title differs", async (t) => {
  const rewriteContrib = [
    {
      id: "enhance",
      title: { en: "Rewrite prompt", "zh-CN": "重写提示词" },
      undoTitle: { en: "Undo", "zh-CN": "撤销" },
    },
  ];
  const official = writePlugin({
    id: "pi.official-enhancements",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: transformContrib },
    main: "module.exports = { onComposerTransform: (input) => 'official:' + input.text };",
  });
  const rewrite = writePlugin({
    id: "pi.custom-rewrite",
    permissions: ["composer.transform"],
    contributes: { composerTransforms: rewriteContrib },
    main: "module.exports = { onComposerTransform: (input) => 'rewrite:' + input.text };",
  });
  const { runtime } = makeRuntime(t);

  await runtime.loadFromPath(official);
  await runtime.loadFromPath(rewrite);

  const transforms = runtime.getComposerTransforms();
  // Both actions share the short id "enhance". The renderer identifies an
  // action by pluginId + "/" + id (useComposerTransforms.ts), so an id-only
  // collapse in the host would silently drop the second plugin's distinct
  // action.
  assert.deepEqual(
    transforms.map((transform) => [transform.pluginId, transform.id, transform.title]),
    [
      ["pi.official-enhancements", "enhance", "增强提示词"],
      ["pi.custom-rewrite", "enhance", "重写提示词"],
    ],
  );
  assert.equal(
    await runtime.runComposerTransform({
      pluginId: "pi.official-enhancements",
      id: "enhance",
      text: "draft",
      modelKey: "provider/model",
    }),
    "official:draft",
  );
  assert.equal(
    await runtime.runComposerTransform({
      pluginId: "pi.custom-rewrite",
      id: "enhance",
      text: "draft",
      modelKey: "provider/model",
    }),
    "rewrite:draft",
  );
});
