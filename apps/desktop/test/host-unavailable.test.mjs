import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  HOST_UNAVAILABLE,
  isHostUnavailableMessage,
} from "../electron/main/ipc/host-unavailable.ts";
import { isHostNotReadyError } from "../src/lib/host-ready-retry.ts";

/*
 * The defect this file pins: every IPC handler rejected with a bare
 * `new Error("host unavailable")` while the host bridge was still starting, and
 * the renderer printed that English string as a red error toast — once per call
 * made during the boot window, on every launch.
 *
 * The fix has three parts, and each is checked here:
 *   1. one wire code, produced by one factory, used by every handler;
 *   2. the renderer never toasts it — it raises one connecting band instead;
 *   3. the band clears on the first healthy host status.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ELECTRON = join(HERE, "..", "electron", "main");

async function mainSideSources() {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  await walk(ELECTRON);
  return Promise.all(
    files.map(async (path) => ({ path, text: await readFile(path, "utf8") })),
  );
}

const sources = await mainSideSources();

test("the rejections carry the spec error code, not an English sentence", () => {
  assert.equal(HOST_UNAVAILABLE, "internal/host unavailable");
  assert.ok(isHostUnavailableMessage(HOST_UNAVAILABLE));
  // The spec's shape for this class: a degraded banner plus a recovery tip, never
  // prose in a toast (docs/spec/03-runtime/08-error-codes.md).
  assert.ok(
    isHostUnavailableMessage("host unavailable"),
    "an un-migrated call site or a plugin may still send the older spelling",
  );
});

test("the renderer classifier recognises the wire code", () => {
  assert.ok(isHostNotReadyError(new Error("internal/host unavailable")));
  assert.ok(isHostNotReadyError(new Error("host unavailable")));
  assert.ok(!isHostNotReadyError(new Error("DATABASE_LOCKED")));
});

test("every IPC handler rejects through the one factory", () => {
  const bare = sources.filter(({ text }) => text.includes('new Error("host unavailable")'));
  assert.deepEqual(
    bare.map(({ path }) => path.slice(ELECTRON.length + 1)),
    [],
    "a bare throw would resurrect the toast on that one path",
  );
  const calls = sources.reduce(
    (total, { text }) => total + (text.match(/hostUnavailable\(\)/g)?.length ?? 0),
    0,
  );
  assert.ok(calls >= 180, `expected the whole surface to go through the factory, saw ${calls}`);
});

test("the store drops the toast and raises the connecting band instead", async () => {
  const slice = await readFile(join(HERE, "..", "src", "stores", "slices", "interaction-slice.ts"), "utf8");
  const showToast = slice.match(/showToast: \(message, options\) => \{[\s\S]*?\n    \},/)?.[0] ?? "";
  assert.ok(showToast, "expected the showToast action");
  assert.match(showToast, /isHostNotReadyError\(message\)/);
  assert.match(showToast, /noteHostLinkStarting\(\)/);
  assert.match(showToast, /return;/, "the toast must not be pushed for this message");

  const initial = await readFile(join(HERE, "..", "src", "stores", "slices", "initial-state.ts"), "utf8");
  assert.match(initial, /hostLinkStarting: false/);

  const state = await readFile(join(HERE, "..", "src", "stores", "app-state.ts"), "utf8");
  assert.match(state, /hostLinkStarting: boolean/);
  assert.match(state, /noteHostLinkStarting: \(\) => void/);
  assert.match(state, /noteHostLinkReady: \(\) => void/);
});

test("the band clears on the first healthy host status", async () => {
  const runtime = await readFile(
    join(HERE, "..", "src", "features", "app", "useAppShellRuntime.tsx"),
    "utf8",
  );
  const onOk = runtime.match(/if \(status\.ok\) \{[\s\S]*?\n      \}/)?.[0] ?? "";
  assert.ok(onOk, "expected the host status handler");
  assert.match(onOk, /noteHostLinkReady\(\)/);

  const shell = await readFile(join(HERE, "..", "src", "features", "app", "AppShell.tsx"), "utf8");
  assert.match(shell, /hostLinkStarting && !backendDown/);
  assert.match(shell, /t\("status\.connecting"\)/);
});

test("the connecting copy exists in both shipped languages", async () => {
  for (const locale of ["en", "zh-CN"]) {
    const catalog = await readFile(
      join(HERE, "..", "..", "..", "packages", "i18n", "src", "locales", locale, "index.ts"),
      "utf8",
    );
    assert.match(catalog, /connecting: "/, `${locale} is missing status.connecting`);
  }
});

test("a restore read retries while the host is starting", async () => {
  const reading = await readFile(
    join(HERE, "..", "src", "stores", "runtime", "transcript-reading-runtime.ts"),
    "utf8",
  );
  assert.match(reading, /retryWhileHostNotReady\(\(\) => read\(id, options\)\)/);
  assert.match(reading, /await readHost\(sessionId, \{/);

  const action = await readFile(
    join(HERE, "..", "src", "stores", "runtime", "transcript-action.ts"),
    "utf8",
  );
  assert.match(action, /retryWhileHostNotReady\(\(\) => runtime\.loadFullSessionMessages/);

  const coordination = await readFile(
    join(HERE, "..", "src", "stores", "runtime", "session-coordination.ts"),
    "utf8",
  );
  assert.match(coordination, /retryWhileHostNotReady\(\(\) => api\.configureSession/);
});
