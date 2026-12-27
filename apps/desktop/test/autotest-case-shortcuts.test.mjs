import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const casesPage = read("services", "autotest", "ui", "src", "views", "Cases.vue");
const palette = read("services", "autotest", "ui", "src", "components", "ProjectNavPalette.vue");
const walkthrough = read("scripts", "autotest-ui-check.mjs");

test("Escape closes the edit/create dialogs and hands focus back to their opener", () => {
  // Dialog opener bookkeeping mirrors the drawer's: one anchor, cleared on close.
  assert.match(casesPage, /const dialogOpener = ref<HTMLElement \| null>\(null\)/);
  assert.match(casesPage, /function rememberDialogOpener\(\)/);
  assert.match(casesPage, /function openCreateDialog\(\)/);
  assert.match(casesPage, /function closeDialogs\(\)/);
  assert.match(casesPage, /if \(opener && document\.contains\(opener\)\) nextTick\(\(\) => opener\.focus\(\)\)/);
  // Escape resolves the top-most surface first: dialogs, then the drawer.
  const escBranch = casesPage.slice(casesPage.indexOf("if (e.key === 'Escape')"));
  assert.match(escBranch, /if \(editOpen\.value \|\| createDialogOpen\.value\)/);
  assert.match(escBranch.slice(escBranch.indexOf("closeDrawer")), /drawerOpen\.value/);
  // Ctrl+N takes the same open path, and the openers are wired at both entry points.
  assert.match(casesPage, /if \(e\.ctrlKey && e\.key === 'n'\) \{\s*e\.preventDefault\(\)\s*openCreateDialog\(\)/);
  assert.match(casesPage, /function openEdit\(c: any\) \{\s*rememberDialogOpener\(\)/);
  assert.equal((casesPage.match(/@click="openCreateDialog"/g) || []).length, 2);
  // Both cancel buttons go through the helper instead of poking the flag.
  assert.equal(
    (casesPage.match(/@click="closeDialogs\(\)" class="flex-1 px-4 py-2 border/g) || []).length,
    2,
  );
});

test("the help table only lists shortcuts the pages actually implement", () => {
  // Ctrl+F is back, pointing at a search input the page really renders.
  assert.match(casesPage, /if \(e\.ctrlKey && e\.key === 'f'\) \{\s*e\.preventDefault\(\)\s*document\.querySelector<HTMLInputElement>\('\[data-case-search\]'\)\?\.focus\(\)/);
  assert.match(casesPage, /data-case-search/);
  assert.match(palette, /搜索用例（用例页）<\/dt><dd class="mono text-muted">Ctrl \+ F<\/dd>/);
  // What else the table lists is implemented too.
  assert.match(palette, /Ctrl \+ N/);
  assert.match(palette, /Ctrl \+ \//);
  assert.match(palette, /关掉浮层 \/ 对话框<\/dt><dd class="mono text-muted">Esc<\/dd>/);
  assert.match(casesPage, /e\.key === '\/'/);
  assert.match(walkthrough, /case_shortcuts_ctrl_n_and_ctrl_slash/);
  assert.match(walkthrough, /case_edit_dialog_closes_on_escape/);
});
