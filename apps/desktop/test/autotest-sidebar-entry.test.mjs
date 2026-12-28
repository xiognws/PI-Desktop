import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function readSource(relativePath) {
  return readFile(new URL(`../src/${relativePath}`, import.meta.url), "utf8");
}

const sidebarSource = await readSource("components/SidebarNavigation.tsx");
const appShellSource = await readSource("features/app/AppShell.tsx");
const pageSource = await readSource("pages/AutotestPage.tsx");

test("sidebar lists autotest as a primary destination after the plugin marketplace", () => {
  const knowledgeIndex = sidebarSource.indexOf('data-nav="knowledge"');
  const pluginsIndex = sidebarSource.indexOf('data-nav="plugins"');
  const autotestIndex = sidebarSource.indexOf('data-nav="autotest"');

  assert.ok(knowledgeIndex >= 0, "sidebar must keep the knowledge entry");
  assert.ok(pluginsIndex > knowledgeIndex, "plugins must follow knowledge");
  assert.ok(
    autotestIndex > pluginsIndex,
    "autotest must follow the plugin marketplace entry",
  );
});

test("the autotest sidebar entry is always shown and navigates to its page", () => {
  const autotestIndex = sidebarSource.indexOf('data-nav="autotest"');
  const entryBlock = sidebarSource.slice(autotestIndex - 200, autotestIndex + 600);

  assert.ok(
    !entryBlock.includes("showAutotest"),
    "the autotest entry must not be gated behind a feature flag",
  );
  assert.ok(
    entryBlock.includes('setPage("autotest")'),
    "clicking the entry must select the autotest page",
  );
  assert.ok(
    entryBlock.includes('t("nav.autotest")'),
    "the entry label must come from the i18n catalog",
  );
});

test("AppShell routes the autotest page to the AutotestPage component", () => {
  assert.ok(
    appShellSource.includes('import("../../pages/AutotestPage")'),
    "AppShell must lazy-load the autotest page",
  );
  assert.ok(
    appShellSource.includes('page === "autotest"'),
    "AppShell must route the autotest page",
  );
});

test("the autotest page describes its unavailable state from the i18n catalog", () => {
  assert.ok(
    pageSource.includes('t("autotest.page.'),
    "the unavailable state must be described from the i18n catalog",
  );
});
