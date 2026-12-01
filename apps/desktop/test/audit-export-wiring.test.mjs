/**
 * Audit export wiring (ADR 0422).
 *
 * A compliance export that exists only as an RPC nobody calls is not a feature, so
 * this walks the chain the user actually takes — a row, a channel, a handler, the
 * host method — and checks the copy exists in every locale.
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
const { IPC } = await import("../../../packages/shared/src/protocol.ts");

test("the channel exists and reaches a handler that calls the host method", () => {
  assert.equal(IPC.invoke.auditExport, "pi-desktop/audit/export");
  const handler = read("apps/desktop/electron/main/ipc/audit-ipc.ts");
  assert.match(handler, /host\.call\("audit\.export", \{ path \}\)/);
  // A dismissed dialog is not a failure.
  assert.match(handler, /reason: "canceled"/);
  // The handler is registered beside the diagnostics bundle.
  assert.match(read("apps/desktop/electron/main/ipc/register.ts"), /registerAuditIpc\(/);
});

test("the renderer can call it and the page offers it", () => {
  assert.match(read("apps/desktop/src/lib/api.ts"), /exportAudit: \(\) =>/);
  const page = read("apps/desktop/src/features/settings/pages/AboutSettings.tsx");
  assert.match(page, /api\.exportAudit\(\)/);
  assert.match(page, /t\("settings\.auditExport"\)/);
});

test("host-core owns the format and refuses a relative path", () => {
  const rpc = read("crates/host-core/src/rpc/audit_rpc.rs");
  assert.match(rpc, /pub fn export_from\(db: &Database/);
  assert.match(rpc, /path must be absolute/);
  const exporter = read("crates/host-core/src/audit_export.rs");
  assert.match(exporter, /pub const AUDIT_SCHEMA: &str = "pi\.audit\/1";/);
  // The footer is what makes the file checkable.
  assert.match(exporter, /"sha256": sha256/);
});

test("every locale names the export row", () => {
  const required = ["settings.auditExport", "settings.auditExportDesc"];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of required) {
      assert.ok(flat[key], `${locale} is missing ${key}`);
    }
  }
});
