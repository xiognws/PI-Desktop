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

test("the case drawer closes on Escape and hands focus back to its opener", () => {
  // The drawer remembers whichever control opened it, only when it was closed:
  // switching cases inside an open drawer must not move that anchor.
  assert.match(casesPage, /const drawerOpener = ref<HTMLElement \| null>\(null\)/);
  assert.match(casesPage, /if \(!drawerOpen\.value\) drawerOpener\.value = document\.activeElement as HTMLElement \| null/);
  assert.match(casesPage, /function closeDrawer\(restoreFocus = true\)/);
  assert.match(casesPage, /if \(restoreFocus && opener && document\.contains\(opener\)\) nextTick\(\(\) => opener\.focus\(\)\)/);
  // Escape is handled in the page-wide shortcut handler; the dialog branch
  // resolves first, then the drawer.
  assert.match(casesPage, /if \(e\.key === 'Escape'\) \{/);
  assert.match(casesPage, /if \(editOpen\.value \|\| createDialogOpen\.value\) \{\s*e\.preventDefault\(\)\s*closeDialogs\(\)/);
  assert.match(casesPage, /if \(drawerOpen\.value\) \{\s*e\.preventDefault\(\)\s*closeDrawer\(\)/);
  // Both close controls and the navigation path use the one helper; nothing
  // sets drawerOpen directly any more.
  assert.match(casesPage, /aria-label="关闭用例详情" title="关闭" @click="closeDrawer\(\)"/);
  assert.match(casesPage, /class="flex-1 px-3 py-2 text-sm border border-line-strong rounded-lg hover:bg-surface-2">关闭<\/button>/);
  assert.match(casesPage, /function openExecution\(executionId: number\) \{\s*closeDrawer\(false\)/);
  assert.doesNotMatch(casesPage, /drawerOpen = false/);
  assert.match(casesPage, /data-case-drawer/);
  assert.match(walkthrough, /case_drawer_closes_on_escape_and_returns_focus/);
});
