import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const casesPage = read("services", "autotest", "ui", "src", "views", "Cases.vue");
const walkthrough = read("scripts", "autotest-ui-check.mjs");

test("the mind map rebuilds on every visit and draws only the visible cases", () => {
  // The container is a v-if div: coming back to the tree means a fresh element,
  // so a cached instance would draw nothing. One timer per rebuild, cleared on leave.
  assert.match(casesPage, /let mindTimer: ReturnType<typeof setTimeout> \| null = null/);
  assert.match(casesPage, /function disposeMindMap\(\)/);
  assert.match(casesPage, /function initMindMap\(\) \{\s*disposeMindMap\(\)\s*if \(viewMode\.value !== 'tree'\) return/);
  assert.match(casesPage, /holder\.innerHTML = ''\s*jm = new jsMind\(options\)\s*jm\.show\(mindData\)/);
  assert.doesNotMatch(casesPage, /^\s*if \(jm\) return\s*$/m);
  assert.match(casesPage, /if \(val === 'tree'\) initMindMap\(\)\s*else disposeMindMap\(\)/);
  // The tree follows the list's visible set *and* its current sort order, and
  // redraws when that ordered list changes.
  assert.match(casesPage, /for \(const c of sortedCases\.value\) \{/);
  assert.match(casesPage, /topic: `用例 \(\$\{visibleCases\.value\.length\}\)`/);
  assert.match(casesPage, /watch\(sortedCases, \(\) => \{\s*if \(viewMode\.value === 'tree'\) initMindMap\(\)/);
  assert.match(walkthrough, /mind_map_renders_nodes_and_follows_the_search/);
  assert.match(walkthrough, /mind_map_leaves_follow_list_sort/);
  // The container says it is a read-only view and what it follows.
  assert.match(casesPage, /title="用例脑图（只读）：按模块分组，组内顺序跟列表当前排序一致；搜索与筛选同样作用到它"/);
});
