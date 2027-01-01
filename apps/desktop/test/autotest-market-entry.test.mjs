import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

/**
 * AutoTest is a surface, not a marketplace item.
 *
 * The workbench is reached from the sidebar, gated by `AppFeatures.autotest`.
 * The plugin market must not advertise it: a marketplace tile duplicated the
 * entry and offered a build-dependent button next to the plugin list. These
 * assertions guard the removal so a later edit does not bring it back.
 */

const read = (path) => readFileSync(resolve(path), "utf8");

const marketPanel = read("src/features/plugins/MarketplacePanel.tsx");
const en = read("../../packages/i18n/src/locales/en/index.ts");
const zhCN = read("../../packages/i18n/src/locales/zh-CN/index.ts");

test("the plugin market renders no AutoTest entry", () => {
  assert.equal(
    existsSync(resolve("src/features/plugins/AutotestEntry.tsx")),
    false,
    "the marketplace entry component is gone",
  );
  assert.doesNotMatch(marketPanel, /AutotestEntry/);
});

test("no shipped locale describes a marketplace AutoTest entry", () => {
  for (const catalog of [en, zhCN]) {
    assert.doesNotMatch(catalog, /autotestEntry/);
  }
});

test("the sidebar stays the only renderer entry point for the workbench", () => {
  const sidebar = read("src/components/SidebarNavigation.tsx");
  assert.match(sidebar, /useAppFeatures\(\)\?\.autotest/);
  assert.match(sidebar, /data-nav="autotest"/);
});
