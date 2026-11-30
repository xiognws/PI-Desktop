/**
 * Rewind wiring contract (ADR 0414).
 *
 * The capability crosses four boundaries — kernel RPC, IPC channel, store flag,
 * dialog — and a missing piece is invisible until someone opens the picker:
 * the command would do nothing, or the dialog would show an empty list forever.
 * These assertions are cheap and point at the exact boundary that broke.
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

test("both IPC channels exist with the wire names the handler registers", () => {
  const protocol = read("packages/shared/src/protocol.ts");
  assert.match(protocol, /agentCheckpoints: "pi-desktop\/agent\/checkpoints"/);
  assert.match(protocol, /agentRewind: "pi-desktop\/agent\/rewind"/);
});

test("main answers both channels and cuts through the host record", () => {
  const ipc = read("apps/desktop/electron/main/ipc/agent-ipc.ts");
  assert.match(ipc, /handle\(IPC\.invoke\.agentCheckpoints/);
  assert.match(ipc, /handle\(IPC\.invoke\.agentRewind/);
  // A rewind is a host-owned truncation; the kernel re-reads the cut prefix.
  assert.match(ipc, /"session\.truncateFrom"/);
  assert.match(ipc, /"agent\.disposeSession"/);
  assert.match(ipc, /rewindCut\(rows, checkpoint\.lastMessageId\)/);
});

test("the composer command opens the picker and the shell mounts it", () => {
  const commands = read("apps/desktop/electron/main/builtin-commands.ts");
  assert.match(commands, /id: "builtin\.session\.rewind"/);
  assert.match(commands, /slash: "rewind"/);
  assert.match(read("apps/desktop/src/lib/commands.ts"), /case "builtin\.session\.rewind"/);
  assert.match(read("apps/desktop/src/features/app/AppShell.tsx"), /<RewindDialog \/>/);
});

test("every locale carries the picker's strings", () => {
  const required = [
    "rewind.title",
    "rewind.hint",
    "rewind.loading",
    "rewind.empty",
    "rewind.messageCount",
    "rewind.confirm",
    "rewind.working",
    "rewind.done",
    "rewind.turnRunning",
    "rewind.filesNote",
  ];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of required) {
      assert.ok(flat[key], `${locale} is missing ${key}`);
    }
  }
});

test("the command opens the picker through the store", async () => {
  const { useAppStore } = await import("../src/stores/app-store.ts");
  const { runPaletteCommand } = await import("../src/lib/commands.ts");
  useAppStore.setState({ rewindDialogOpen: false });
  await runPaletteCommand("builtin.session.rewind");
  assert.equal(useAppStore.getState().rewindDialogOpen, true);
  useAppStore.getState().setRewindDialogOpen(false);
  assert.equal(useAppStore.getState().rewindDialogOpen, false);
});
