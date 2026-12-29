#!/usr/bin/env node
/**
 * Session artifacts: tree roots, A/M status and byte previews.
 *
 * Run: node verify-artifacts.mjs
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "pi-file-artifacts-"));
const output = join(temp, "artifacts.cjs");
const entry = join(temp, "entry.tsx");

writeFileSync(entry, `
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { artifactRows, artifactGroups, visibleArtifactRows, buildArtifactTree, artifactStatus, artifactTreeCollapseKeys, flattenArtifactTree } from ${JSON.stringify(join(here, "src/lib/artifactTree.ts"))};
import { decodePreview, mimeFromPath, compareLines, indexArtifacts, loadArtifactPage, fileKey } from ${JSON.stringify(join(here, "src/lib/sessionArtifacts.ts"))};
import { ArtifactTree } from ${JSON.stringify(join(here, "src/components/ArtifactTree.tsx"))};
import { ArtifactContent } from ${JSON.stringify(join(here, "src/components/ArtifactPreview.tsx"))};
import { SessionArtifacts } from ${JSON.stringify(join(here, "src/components/SessionArtifacts.tsx"))};
import { makeT } from ${JSON.stringify(join(here, "src/i18n.ts"))};

export { artifactRows, artifactGroups, visibleArtifactRows, buildArtifactTree, artifactStatus, artifactTreeCollapseKeys, flattenArtifactTree, decodePreview, mimeFromPath, compareLines, indexArtifacts, loadArtifactPage, fileKey };
const sampleItem = {
  versionId: "v1", revision: 2, turnNumber: 1, source: "native",
  path: "C:\\\\Work\\\\project\\\\src\\\\a.ts", outcome: "completed", createdAt: 1, size: 12, unavailable: null,
};
export function renderRows(groups, layout, options = {}) {
  const model = artifactRows(groups, layout);
  return renderToStaticMarkup(React.createElement(ArtifactTree, {
    t: makeT("en"), rows: model.rows, layout,
    statusOf: options.statusOf ?? (item => artifactStatus([], item)),
    active: model.files.get(options.activeFileKey ?? options.activeVersionId),
    collapsed: options.collapsed ?? new Set(), onToggle() {}, onSelect() {},
  }));
}
export function renderTree(tree, options) {
  return renderRows([{tree, scope: "test"}], "tree", options);
}
export function renderList(tree, options) {
  return renderRows([{tree, scope: "test"}], "list", options);
}
export function renderContent() {
  const t = makeT("en");
  const older = { ...sampleItem, versionId: "v0", revision: 1 };
  return renderToStaticMarkup(React.createElement(ArtifactContent, {
    t, locale: "en", base: "dark", sessionId: "s1",
    item: sampleItem, previous: older, versions: [sampleItem, older],
    status: { glyph: "M", kind: "modified" }, displayPath: sampleItem.path,
    tablePageSize: 1000, onTablePageSize() {}, onSelectVersion() {}, onLink() {},
  }));
}
export function renderShell(open) {
  const t = makeT("en");
  return renderToStaticMarkup(React.createElement(SessionArtifacts, {
    t, locale: "en", base: "dark", remoteReadOnly: false,
    currentPath: null, currentName: null, roots: [],
    sidebarOpen: open,
    sidebar: { width: 260, dragging: false, splitter: { tabIndex: 0 } },
    tablePageSize: 1000, onTablePageSize() {}, onLink() {},
  }));
}
`);

let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && detail !== undefined ? `  → ${detail}` : ""}`);
};

const artifact = (path, versionId = "v1", revision = 1, turnNumber = 1) => ({
  versionId, revision, turnNumber,
  source: /^[A-Za-z]:/.test(path) || path.startsWith("/") ? "native" : "managed-output",
  path, outcome: "completed", createdAt: 1, size: 12, unavailable: null,
});

try {
  await build({
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    outfile: output,
    nodePaths: [join(here, "node_modules")],
    loader: { ".css": "empty" },
    plugins: [{
      name: "artifact-view-test-stubs",
      setup(builder) {
        builder.onResolve({ filter: /PdfView$/ }, () => ({ path: "pdf-view-stub", namespace: "stub" }));
        builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export function PdfView() { return null; }",
          loader: "js",
        }));
      },
    }],
    logLevel: "silent",
  });
  const api = createRequire(import.meta.url)(output);
  const project = "C:\\\\Work\\\\project";
  const context = { currentPath: project, currentName: "project", roots: [{ path: project, name: "project" }] };
  const inside = [
    artifact("C:\\\\Work\\\\project\\\\src\\\\a.ts", "a1", 2, 1),
    artifact("C:\\\\Work\\\\project\\\\docs\\\\b.md", "b1", 1, 1),
  ];

  // ── 1. All files inside the current directory: one tree without a root row ──
  const insideTree = api.buildArtifactTree(inside, context);
  check(insideTree.showRoots === false, "all-inside tree hides root headers", JSON.stringify(insideTree.roots.map(r => r.name)));
  check(insideTree.roots.length === 1 && insideTree.roots[0].current === true, "current root is current");
  check(insideTree.roots[0].name === "project", "current root label follows the folder name");
  check(JSON.stringify(insideTree.roots[0].children.map(node => node.name)) === JSON.stringify(["docs", "src"]),
    "folders sort before files", insideTree.roots[0].children.map(node => node.name).join(","));
  const insideHtml = api.renderTree(insideTree);
  check(insideHtml.includes("art-tree-file") && insideHtml.includes("b.md") && insideHtml.includes("a.ts"),
    "flat tree renders both files");
  check(!insideHtml.includes("art-tree-root-toggle"), "flat tree omits root toggle rows");
  check(!/File change|Command output|Presented|Turn \\d/.test(insideHtml),
    "tree rows omit source, outcome and turn text");
  const insideKeys = api.artifactTreeCollapseKeys(insideTree, "test");
  check(insideKeys.includes("test:current:src") && insideKeys.includes("test:current:docs"),
    "folder collapse keys include every folder", JSON.stringify(insideKeys));
  check(!insideKeys.some(key => key.includes(":root:")), "rootless tree has no root collapse key");
  const collapsedHtml = api.renderTree(insideTree, { collapsed: new Set(["test:current:src"]) });
  check(collapsedHtml.includes('aria-expanded="false"') && !collapsedHtml.includes("a.ts"),
    "collapsed folder hides its files");
  const flatInside = api.flattenArtifactTree(insideTree);
  check(JSON.stringify(flatInside.map(entry => entry.path)) === JSON.stringify(["docs/b.md", "src/a.ts"]),
    "flattened list keeps relative folder paths", JSON.stringify(flatInside.map(entry => entry.path)));
  const listHtml = api.renderList(insideTree);
  check(listHtml.includes('data-artifact-layout="list"') && listHtml.includes("art-list-file"),
    "list view renders flat file rows");
  check(listHtml.includes("docs/b.md") && listHtml.includes("src/a.ts"),
    "list rows show relative paths");
  check(!listHtml.includes("art-tree-folder") && !listHtml.includes('role="tree"'),
    "list view does not render tree containers");
  const activeList = api.renderList(insideTree, { activeFileKey: api.fileKey(inside[0]) });
  check(activeList.includes('data-selected="true"'), "list highlights the active file");

  // ── 2. A file outside the current directory: both roots are rendered ─────────
  const outside = artifact("C:\\\\Work\\\\project2\\\\src\\\\c.ts", "c1", 3, 1);
  const outsideTree = api.buildArtifactTree([...inside, outside], context);
  check(outsideTree.showRoots === true, "outside file turns on root headers");
  check(JSON.stringify(outsideTree.roots.map(root => [root.name, root.current])) ===
    JSON.stringify([["project", true], ["project2", false]]),
    "current root and sibling folder both appear", JSON.stringify(outsideTree.roots.map(root => root.name)));
  const project2 = outsideTree.roots.find(root => root.name === "project2");
  check(project2 && project2.children[0]?.name === "src" && project2.children[0]?.children[0]?.name === "c.ts",
    "outside tree keeps its folder hierarchy");
  const outsideHtml = api.renderTree(outsideTree);
  check(outsideHtml.includes("art-tree-root-toggle"), "rooted tree renders root toggles");
  check(outsideHtml.includes(">project2<") && outsideHtml.includes(">project<"), "both root labels are visible");
  const outsideKeys = api.artifactTreeCollapseKeys(outsideTree, "test");
  check(outsideKeys.some(key => key.startsWith("test:root:")), "rooted tree exposes root collapse keys");
  const flatOutside = api.flattenArtifactTree(outsideTree);
  check(flatOutside.some(entry => entry.path === "project2/src/c.ts"),
    "flattened list prefixes external root names", JSON.stringify(flatOutside.map(entry => entry.path)));
  const outsideList = api.renderList(outsideTree);
  check(outsideList.includes("project2/src/c.ts"), "rooted list shows root-qualified paths");
  const allCollapsed = api.renderTree(outsideTree, { collapsed: new Set(outsideKeys) });
  check(!allCollapsed.includes("c.ts") && !allCollapsed.includes("a.ts"),
    "collapsing every key hides all nested files");

  // ── 3. Another workspace root is labelled from workspace metadata ────────────
  const rootsContext = {
    currentPath: project,
    currentName: "project",
    roots: [{ path: project, name: "project" }, { path: "C:\\\\Work\\\\project2", name: "project2" }],
  };
  const rooted = api.buildArtifactTree([...inside, outside], rootsContext);
  check(JSON.stringify(rooted.roots.map(root => root.name)) === JSON.stringify(["project", "project2"]),
    "known workspace roots reuse their configured names", JSON.stringify(rooted.roots.map(root => root.name)));

  // ── 4. Managed command outputs (relative paths) stay separate ────────────────
  const outputTree = api.buildArtifactTree([...inside, artifact("daily.csv", "d1", 4, 2)], context);
  check(outputTree.showRoots === true, "managed output outside the project requires roots");
  check(JSON.stringify(outputTree.roots.map(root => root.name)) === JSON.stringify(["project", "outputs"]),
    "outputs tree follows the project tree", JSON.stringify(outputTree.roots.map(root => root.name)));
  const onlyOutput = api.buildArtifactTree([artifact("daily.csv", "d1")], context);
  check(onlyOutput.showRoots === true && onlyOutput.roots[0]?.name === "outputs",
    "only-output session still shows the outputs root");

  // ── 5. No current directory: every artifact tree is rooted ───────────────────
  const detached = api.buildArtifactTree([artifact("C:\\\\Work\\\\project\\\\src\\\\a.ts")], {});
  check(detached.showRoots === true, "detached project shows root headers");

  // ── 6. A/M status is derived from retained versions ──────────────────────────
  const older = artifact("C:\\\\Work\\\\project\\\\src\\\\a.ts", "a1", 1, 1);
  const newer = artifact("C:\\\\Work\\\\project\\\\src\\\\a.ts", "a2", 2, 2);
  check(api.artifactStatus([newer, older], older).glyph === "A", "first retained version is A");
  check(api.artifactStatus([newer, older], newer).glyph === "M", "later retained version is M");
  const statusTree = api.buildArtifactTree([older], context);
  const statusHtml = api.renderTree(statusTree, {
    statusOf: item => api.artifactStatus([newer, older], item),
  });
  check(statusHtml.includes('aria-label="Added"'), "tree file row announces A status");
  const statusList = api.renderList(statusTree, { statusOf: item => api.artifactStatus([newer, older], item) });
  check(statusList.includes('aria-label="Added"'), "list file row announces A status");

  const many = Array.from({length: 2000}, (_, i) => artifact('/work/src/file' + (2000 - i) + '.ts', 'v' + i, 2000 - i, 2000 - i));
  for (const byTurn of [false, true]) {
    const { rows } = api.indexArtifacts(many, byTurn);
    const groups = api.artifactGroups(rows, byTurn, { currentPath: '/work' });
    assert.equal(groups.length, byTurn ? many.length : 1);
    for (const layout of ['tree', 'list']) {
      const model = api.artifactRows(groups, layout);
      const selected = model.files.get(byTurn ? many[0].versionId : api.fileKey(many[0]));
      assert.equal(selected.item.versionId, many[0].versionId);
      const html = api.renderRows(groups, layout);
      const mounted = html.match(/data-art-index=/g)?.length;
      check(mounted > 0 && mounted <= 60 && html.includes('data-count="' + model.rows.length + '"'),
        layout + (byTurn ? ' by turn' : ' by file') + ' uses a single bounded window');
      if (byTurn) {
        const { visible } = api.visibleArtifactRows(model.rows, new Set(model.branches));
        assert.equal(visible.length, many.length);
        assert.ok(visible.every(row => row.kind === 'turn'));
        assert.match(html, /art-turn-group/);
      } else {
        assert.equal(model.rows.at(-1).name, 'file2000.ts');
        assert.equal(model.rows.at(-2).name, 'file1999.ts');
      }
    }
  }
  const page = (items, nextBeforeRevision = null) => ({items, nextBeforeRevision, turnCount: 10});
  const first = page([newer], 2);
  const loaded = await api.loadArtifactPage(first, 2, async cursor => {
    assert.equal(cursor, 2);
    return page([older]);
  }, () => true);
  const identical = await api.loadArtifactPage(loaded, undefined, async () => structuredClone(loaded), () => true);
  assert.equal(identical.items, loaded.items);
  const arrived = artifact('/work/latest.md', 'latest', 3, 3);
  const refreshed = await api.loadArtifactPage(loaded, undefined, async cursor => cursor ? page([older]) : page([arrived, newer], 2), () => true);
  const indexed = api.indexArtifacts(refreshed.items, false);
  assert.equal(indexed.byId.get(older.versionId), older);
  assert.equal(indexed.previous.get(newer.versionId), older);
  assert.equal(await api.loadArtifactPage(first, 2, async () => page([older]), () => false), undefined);
  await assert.rejects(api.loadArtifactPage(first, 2, async () => { throw Error('offline'); }, () => true));
  assert.deepEqual(first.items, [newer]);
  check(true, 'pagination retains older selection and comparison; unchanged refresh reuses items, stale responses discarded');

  // ── 7. Byte previews decode safely without treating untrusted bytes as HTML ──
  const text = api.decodePreview(Buffer.from("# 标题\\n正文").toString("base64"), "docs/a.md");
  check("text" in text && text.text.includes("标题"), "UTF-8 text preview decodes", JSON.stringify(text));
  const png = api.decodePreview(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"), "img.png");
  check("dataUri" in png && png.kind === "image" && png.mime === "image/png", "PNG magic becomes an image data URI");
  const pdf = api.decodePreview(Buffer.from("%PDF-1.7\\n").toString("base64"), "doc.pdf");
  check("dataUri" in pdf && pdf.kind === "pdf" && pdf.mime === "application/pdf", "PDF preview uses the PDF viewer");
  const binary = api.decodePreview(Buffer.from([0, 255, 2]).toString("base64"), "data.bin");
  check("unavailable" in binary && binary.unavailable === "binary", "binary bytes stay unavailable");
  check(api.mimeFromPath("A.MP4") === "video/mp4", "path extension normalizes media mime");
  const diff = api.compareLines("a\\nb", "a\\nc");
  check(diff && diff.some(line => line.kind === "remove") && diff.some(line => line.kind === "add"),
    "line comparison returns add/remove lines");

  // ── 8. The real shell and content bar render with the workbench primitives ──
  const shellOpen = api.renderShell(true);
  check(shellOpen.includes('id="fm-sidebar"') && shellOpen.includes('class="fm-gutter"'),
    "artifact shell renders the sidebar, gutter and content", shellOpen.slice(0, 200));
  check(shellOpen.includes('aria-labelledby="fm-sidebar-artifacts"'), "artifact sidebar uses its rail label");
  const shellClosed = api.renderShell(false);
  check(shellClosed.includes('id="fm-sidebar"') && !shellClosed.includes('fm-gutter'),
    "collapsed artifact sidebar removes the gutter and keeps the content area");
  const contentHtml = api.renderContent();
  for (const token of ["fm-content-bar", "fm-document-tabs", "art-version-select", "art-preview-stage", "fm-icon-button", "Reveal original", "Save as…"]) {
    check(contentHtml.includes(token), `artifact content renders ${token}`);
  }
  check(!contentHtml.includes("art-actions") && !contentHtml.includes("art-row"),
    "artifact content no longer uses the retired standalone button/list classes");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`${failures} artifact check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log("Session artifacts: tree roots, status and preview checks passed.");
}
