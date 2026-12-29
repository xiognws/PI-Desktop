#!/usr/bin/env node
/**
 * The workbench shell: activity rail + one swappable sidebar + tabbed content.
 *
 * Static render checks for the real workbench primitives, side-aware sizing
 * and main-process sidebarPosition persistence. Keyboard behavior, view
 * mounting and Git operation lifecycles are covered in Electron.
 *
 * Run: node verify-workbench.mjs
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "pi-file-workbench-"));
const output = join(temp, "workbench.cjs");

try {
  await build({
    stdin: {
      contents: `
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityRail, StatusBar, ContentBar, Segmented } from ${JSON.stringify(join(here, "src/components/Workbench.tsx"))};
import { sidebarBounds, sidebarDragWidth, sidebarKeyDelta } from ${JSON.stringify(join(here, "src/lib/sidebarSize.ts"))};
import { makeT, COPY_TABLES } from ${JSON.stringify(join(here, "src/i18n.ts"))};
export { commitGraph } from ${JSON.stringify(join(here, "src/lib/commitGraph.ts"))};
export { COPY_TABLES, sidebarBounds, sidebarDragWidth, sidebarKeyDelta };
const t = makeT("en");
export function rail(props) {
  return renderToStaticMarkup(React.createElement(ActivityRail, {
    view: "files", onView() {}, hidden: false, badge: 7,
    labels: { files: t("viewFiles"), search: t("viewSearch"), git: t("viewGit"), artifacts: t("viewArtifacts") },
    ...props,
  }));
}
export function status(props) {
  return renderToStaticMarkup(React.createElement(StatusBar, {
    branch: "main", upstream: "origin/main", ahead: 2, behind: 0,
    watching: true, watchLabel: t("statusWatching"), position: "12:5", kind: "TS", t, ...props,
  }));
}
export function bar(children) {
  return renderToStaticMarkup(React.createElement(ContentBar, null, children));
}
export function segmented(props) {
  return renderToStaticMarkup(React.createElement(Segmented, {
    label: t("viewMode"), value: "source",
    options: [{ value: "source", label: t("editMode") }, { value: "markdown", label: t("previewMode") }],
    onChange() {}, ...props,
  }));
}
export { t };
`,
      resolveDir: here,
    },
    platform: "node",
    bundle: true,
    format: "cjs",
    jsx: "automatic",
    outfile: output,
  });
  const api = createRequire(import.meta.url)(output);
  const history = [
    { oid: "merge", parents: ["main", "side", "other"] },
    { oid: "other", parents: ["base"] },
    { oid: "side", parents: ["base"] },
    { oid: "main", parents: ["base"] },
    { oid: "base", parents: [] },
    { oid: "unrelated", parents: [] },
  ];
  const graph = api.commitGraph(history);
  assert.deepEqual(api.commitGraph(history.slice(0, 3)), graph.slice(0, 3));
  assert.deepEqual(graph[0].edges.map(edge => edge.to), [graph[3].lane, graph[2].lane, graph[1].lane]);
  assert.equal(new Set(graph[0].edges.map(edge => edge.to)).size, 3);
  for (const row of graph.slice(1, 4)) assert.equal(row.edges[0].to, graph[4].lane);
  assert.equal(graph[4].edges.length, 0);
  assert.equal(graph[5].incoming, false);

  // ── 1. 活动栏：三个视图 + 一条可折叠侧栏 ────────────────────────────────
  const rail = api.rail();
  const views = [...rail.matchAll(/data-view="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(views, ["files", "search", "git", "artifacts"]);
  assert.match(api.rail({ view: "artifacts" }), /data-view="artifacts" aria-controls="fm-sidebar" aria-selected="true"/);
  assert.match(rail, /role="tablist"/, "the rail is a tablist so arrow keys have a home");
  assert.match(rail, /aria-orientation="vertical"/, "it stacks vertically");
  assert.match(rail, /aria-selected="true"[^>]*data-view="files"|data-view="files"[^>]*aria-selected="true"/,
    "the current view must be the selected tab");
  assert.equal((rail.match(/aria-selected="true"/g) ?? []).length, 1, "only one tab may be selected");
  assert.match(rail, /class="fm-rail-badge"[^>]*>7</, "the source-control entry carries the dirty count");
  // Collapsed: nothing selected (the sidebar is not showing a view), badge stays.
  const collapsed = api.rail({ hidden: true });
  assert.equal((collapsed.match(/aria-selected="true"/g) ?? []).length, 0, "a collapsed sidebar selects no rail entry");
  assert.match(collapsed, /fm-rail-badge/, "the badge keeps reporting dirty files while collapsed");
  // A zero count must not render a badge at all.
  assert.doesNotMatch(api.rail({ badge: 0 }), /fm-rail-badge/, "no badge when the tree is clean");
  // Huge counts are capped so the badge stays compact.
  assert.match(api.rail({ badge: 1234 }), />99\+</, "counts above 99 are shown as 99+");
  // Horizontal bottom rail follows the sidebar position (left default and right) with horizontal orientation.
  const bottomLeft = api.rail({ horizontal: true });
  assert.match(bottomLeft, /class="fm-rail fm-rail-bottom"/, "horizontal rail uses bottom bar class");
  assert.match(bottomLeft, /data-sidebar-position="left"/, "horizontal rail defaults to left alignment");
  assert.match(bottomLeft, /aria-orientation="horizontal"/, "horizontal rail advertises horizontal tablist orientation");
  const bottomRight = api.rail({ horizontal: true, position: "right" });
  assert.match(bottomRight, /class="fm-rail fm-rail-bottom"/, "horizontal rail uses bottom bar class");
  assert.match(bottomRight, /data-sidebar-position="right"/, "horizontal rail aligns with the sidebar side");
  assert.match(bottomRight, /aria-orientation="horizontal"/, "horizontal rail advertises horizontal tablist orientation");

  // ── 2. 状态栏：只在有值时出现，并且是可读的事实 ──────────────────────────
  const status = api.status();
  assert.match(status, />main</, "the branch is shown");
  assert.match(status, />origin\/main</, "the upstream is shown next to it");
  assert.match(status, /↑2/, "ahead count comes from the same place as the branch");
  assert.match(status, /Watching/, "the watch state is visible without opening a menu");
  assert.match(status, />12:5</, "the caret position is on the right");
  assert.doesNotMatch(api.status({ branch: null }), /current branch/i, "no empty branch chip");
  assert.doesNotMatch(api.status({ ahead: 0, behind: 0 }), /↑|↓/, "in sync: no arrow noise");
  assert.doesNotMatch(api.status({ watching: null }), /Watching|Not watching/, "a remote read-only workspace reports no watch state");

  // ── 3. 内容区顶栏 + 分段控件 ────────────────────────────────────────────
  const segmented = api.segmented();
  assert.match(segmented, /role="tablist"/, "the view switch is a tablist");
  assert.equal((segmented.match(/role="tab"/g) ?? []).length, 2, "one tab per available view");
  assert.match(segmented, /aria-selected="true"[^>]*>\s*<span>Edit</,
    "the active view is marked, so a diff cannot look active at the same time");
  // Switching views must be a single select: exactly one aria-selected="true".
  assert.equal((api.segmented({ value: "markdown" }).match(/aria-selected="true"/g) ?? []).length, 1,
    "exactly one view is selected at a time");
  assert.match(api.bar("<b>x</b>"), /class="fm-content-bar"[^>]*>&lt;b&gt;x&lt;\/b&gt;/,
    "the bar hosts whatever toolbar the tab supplies");

  // ── 4. 侧栏宽度边界（底部活动栏 CHROME = 4）与左右停靠拖拽/键盘方向 ───
  assert.deepEqual(api.sidebarBounds(0), { min: 220, max: 520 }, "unmeasured body falls back to defaults");
  // 600px body minus 4px splitter = 596px available; reserving 280px leaves 316px max (46px more than old vertical rail).
  assert.deepEqual(api.sidebarBounds(600), { min: 220, max: 316 }, "sidebarBounds accounts only for the 4px splitter");
  // 400px narrow body: 396 - ceil(396 * 0.56) = 396 - 222 = 174, clamping min down to max.
  assert.deepEqual(api.sidebarBounds(400), { min: 174, max: 174 }, "narrow body reserves content width");
  assert.equal(api.sidebarDragWidth(300, 40, "left", 220, 520), 340, "dragging right grows a left sidebar");
  assert.equal(api.sidebarDragWidth(300, 40, "right", 220, 520), 260, "dragging right shrinks a right sidebar");
  assert.equal(api.sidebarDragWidth(300, -40, "right", 220, 520), 340, "dragging left grows a right sidebar");
  assert.equal(api.sidebarDragWidth(300, -500, "right", 220, 520), 520, "right sidebar drag clamps to max");
  assert.equal(api.sidebarDragWidth(300, 500, "right", 220, 520), 220, "right sidebar drag clamps to min");
  assert.equal(api.sidebarKeyDelta("ArrowRight", "left"), 16);
  assert.equal(api.sidebarKeyDelta("ArrowLeft", "left"), -16);
  assert.equal(api.sidebarKeyDelta("ArrowLeft", "right"), 16, "ArrowLeft grows a right sidebar");
  assert.equal(api.sidebarKeyDelta("ArrowRight", "right"), -16, "ArrowRight shrinks a right sidebar");
  assert.equal(api.sidebarKeyDelta("Enter", "right"), 0);

  // ── 5. 主进程 prefs：sidebarPosition 默认值、持久化与非法值过滤 ─────────
  const previousPi = globalThis.pi;
  let storedSettings = { fmPrefs: { sidebarWidth: 320 } }; // legacy persisted prefs without sidebarPosition
  globalThis.pi = {
    workspace: { get: async () => null },
    plugin: {
      getDataPath: async () => join(temp, "data"),
      getSettings: async () => storedSettings,
      setSettings: async (value) => { storedSettings = value; },
    },
    fs: {},
  };
  try {
    const req = createRequire(import.meta.url);
    const mainPath = join(here, "..", "main.js");
    delete req.cache[req.resolve(mainPath)];
    const plugin = req(mainPath);
    await plugin.onLoad();
    const hello = await plugin.onPanelInvoke("fm.hello", {});
    assert.equal(hello.ok, true);
    assert.equal(hello.prefs.sidebarPosition, "left", "legacy prefs without sidebarPosition default to left");
    assert.equal(hello.prefs.sidebarWidth, 320, "existing sidebarWidth is preserved");
    const rightRes = await plugin.onPanelInvoke("fm.prefs.set", { partial: { sidebarPosition: "right" } });
    assert.equal(rightRes.prefs.sidebarPosition, "right", "sidebarPosition accepts right");
    assert.equal(storedSettings.fmPrefs.sidebarPosition, "right", "sidebarPosition persists to plugin settings");
    const invalidRes = await plugin.onPanelInvoke("fm.prefs.set", { partial: { sidebarPosition: "top" } });
    assert.equal(invalidRes.prefs.sidebarPosition, "right", "invalid sidebarPosition is ignored");
    const leftRes = await plugin.onPanelInvoke("fm.prefs.set", { partial: { sidebarPosition: "left" } });
    assert.equal(leftRes.prefs.sidebarPosition, "left", "sidebarPosition switches back to left");
    await plugin.onUnload();
  } finally {
    if (previousPi === undefined) delete globalThis.pi;
    else globalThis.pi = previousPi;
  }

  // ── 6. 文案：新界面用到的键中英都有 ──────────────────────────────────────
  const { COPY_TABLES } = api;
  assert.deepEqual(Object.keys(COPY_TABLES.zh).sort(), Object.keys(COPY_TABLES.en).sort());
  for (const [locale, copy] of Object.entries(COPY_TABLES)) {
    for (const [key, value] of Object.entries(copy)) assert.ok(value, `missing ${locale} copy for ${key}`);
  }

  console.log("WORKBENCH VERIFY PASSED: rail/status/bar wiring, single selected view, sidebar bounds/side/prefs, badge caps and bilingual copy");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
