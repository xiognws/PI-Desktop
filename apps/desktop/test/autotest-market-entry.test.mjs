import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

/**
 * The AutoTest entry offered in the plugin market.
 *
 * AutoTest ships as an optional surface, not as a bundled plugin: the main
 * process decides at startup whether this build carries it, from what is on
 * disk. These assertions guard the contract that makes the entry safe to show,
 * namely that the renderer asks before offering it, that the entry vanishes
 * when the answer is no, and that opening it goes through the existing bridge
 * instead of a URL the renderer built itself.
 */

const read = (path) => readFileSync(resolve(path), "utf8");

const entry = read("src/features/plugins/AutotestEntry.tsx");
const marketPanel = read("src/features/plugins/MarketplacePanel.tsx");
const protocol = read("../../packages/shared/src/protocol.ts");
const appIpc = read("electron/main/ipc/app-ipc.ts");
const sharedIndex = read("../../packages/shared/src/index.ts");
const en = read("../../packages/i18n/src/locales/en/index.ts");
const zhCN = read("../../packages/i18n/src/locales/zh-CN/index.ts");

test("the shared protocol declares the feature probe used to gate the entry", () => {
  assert.match(protocol, /appGetFeatures:\s*"pi-desktop\/app\/getFeatures"/);
  // The capabilities contract lives in the surfaces module, which must stay
  // reachable from the renderer through the package entry point.
  assert.match(sharedIndex, /surfaces/);
});

test("the main process answers the probe with what it resolved at startup", () => {
  assert.match(appIpc, /appFeatures:\s*AppFeatures/);
  assert.match(appIpc, /handle\(IPC\.invoke\.appGetFeatures/);
});

test("the entry renders only when the build carries the AutoTest surface", () => {
  assert.match(entry, /api\s*\n?\s*\.getFeatures\(\)/);
  assert.match(entry, /features\.autotest/);
  // A build that cannot answer must not leave a button behind.
  assert.match(entry, /if \(!available\) return null;/);
});

test("opening the workbench goes through the bridge, never a renderer-built URL", () => {
  assert.match(entry, /api\s*\n?\s*\.autotestWorkbenchOpenWindow\(\)/);
  assert.doesNotMatch(entry, /127\.0\.0\.1|localhost|http:\/\//);
});

test("a failed open stays observable and is not swallowed", () => {
  assert.match(entry, /role="alert"/);
  assert.match(entry, /plugins\.autotestEntryFailed/);
});

test("the plugin market renders the entry above the market list", () => {
  assert.match(marketPanel, /import \{ AutotestEntry \} from "\.\/AutotestEntry";/);
  const entryAt = marketPanel.indexOf("<AutotestEntry t={t} />");
  const listAt = marketPanel.indexOf("plugins-browse-bar");
  assert.ok(entryAt > 0, "the market panel renders the AutoTest entry");
  assert.ok(listAt > entryAt, "the entry sits above the browse bar");
});

test("both shipped locales describe the entry", () => {
  for (const catalog of [en, zhCN]) {
    for (const key of [
      "autotestEntryTitle",
      "autotestEntryDescription",
      "autotestEntryOpen",
      "autotestEntryOpening",
      "autotestEntryFailed",
    ]) {
      assert.match(catalog, new RegExp(`${key}:`), `missing ${key}`);
    }
  }
});
