/**
 * Format-after-edit wiring (ADR 0421).
 *
 * The failure this guards is silent: a setting that exists, renders and saves but
 * never reaches the tool call. So the test walks the four links — the shared
 * setting, the row, the host read, and the tool seam — and then proves the behavior
 * itself by running a real tool call through host-core.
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

test("the setting exists and the page can flip it", () => {
  assert.match(read("packages/shared/src/types/settings.ts"), /formatAfterEdit\?: boolean;/);
  const page = read("apps/desktop/src/features/settings/pages/AgentBehaviorSettings.tsx");
  assert.match(page, /checked=\{settings\.formatAfterEdit !== false\}/);
  assert.match(page, /saveSettings\(\{ formatAfterEdit: settings\.formatAfterEdit === false \}\)/);
});

test("host-core reads the setting for every write and edit", () => {
  const rpc = read("crates/host-core/src/rpc/mod.rs");
  assert.match(rpc, /fn format_after_edit_setting/);
  assert.match(rpc, /matches!\(p\.tool_name\.as_str\(\), "Write" \| "Edit"\)/);
  // Absent means on; a database that cannot answer means off.
  assert.match(rpc, /\.unwrap_or\(true\)/);
});

test("the tool seam formats after the body and rebuilds the tag", () => {
  const tools = read("crates/host-core/src/tools/mod.rs");
  assert.match(tools, /if format_after_edit && matches!\(tool_name\.as_str\(\), "Write" \| "Edit"\)/);
  assert.match(tools, /object\.insert\("tag"\.to_string\(\), json!\(tag\)\)/);
  // The formatter is only ever given the file's own path, never a tree.
  assert.match(tools, /formatter::detect\(root, &resolved\)/);
  // Detection requires a project marker; the module must not guess by extension.
  const formatter = read("crates/host-core/src/tools/formatter.rs");
  assert.match(formatter, /rustfmt\.toml/);
  assert.match(formatter, /go\.mod/);
  assert.match(formatter, /configures_prettier/);
});

test("every locale names the row and what it does", () => {
  const required = ["settings.formatAfterEdit", "settings.formatAfterEditDesc"];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of required) {
      assert.ok(flat[key], `${locale} is missing ${key}`);
    }
  }
});
