/**
 * Output style wiring contract (ADR 0418).
 *
 * The failure this guards is silent: a style that is stored, labelled and shown
 * in Settings but never reaches the prompt. So the test checks the four links —
 * catalog, setting, launch merge, and the picker — plus the one promise that
 * makes a style safe: it never talks about permission.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(resolve(ROOT, rel), "utf8");

const { catalogs } = await import("../../../packages/i18n/src/index.ts");
const { flattenCatalog } = await import("../../../packages/i18n/src/locale-info.ts");
const styles = await import("../../../packages/shared/src/output-styles.ts");

test("the catalog has the three styles and no others", () => {
  assert.deepEqual([...styles.OUTPUT_STYLE_IDS], ["default", "concise", "explanatory"]);
  assert.equal(styles.outputStyleInstruction("default"), null);
  for (const id of ["concise", "explanatory"]) {
    const text = styles.outputStyleInstruction(id);
    assert.ok(text && text.includes("Output style:"), `${id} has an instruction`);
    assert.match(text, /how you write, not what you are allowed to do/);
  }
});

test("the launch merges the style into the custom prompt the kernel already reads", () => {
  const launch = read("apps/desktop/electron/main/runtime/session-launch.ts");
  assert.match(launch, /withOutputStyle\(\s*\n\s*await loadCustomSystemPrompt/);
  assert.match(launch, /resolveOutputStyle\(settings\.outputStyle\)/);
  // The setting has to exist for the launch to read it.
  assert.match(read("packages/shared/src/types/settings.ts"), /outputStyle\?:/);
});

test("the picker offers exactly the catalog", () => {
  const page = read("apps/desktop/src/features/settings/pages/AgentBehaviorSettings.tsx");
  assert.match(page, /saveSettings\(\{ outputStyle: style as OutputStyleId \}\)/);
  for (const id of ["default", "concise", "explanatory"]) {
    assert.ok(page.includes(`id: "${id}"`), `picker lists ${id}`);
  }
});

test("every locale names the style and its three options", () => {
  const required = [
    "settings.outputStyle",
    "settings.outputStyleDesc",
    "settings.outputStyleDefault",
    "settings.outputStyleConcise",
    "settings.outputStyleExplanatory",
  ];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of required) {
      assert.ok(flat[key], `${locale} is missing ${key}`);
    }
  }
});
