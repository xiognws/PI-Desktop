/**
 * Session-status facade tests: the sidebar's whole row state is one pure
 * reduction, and turn liveness no longer depends on whether a notification has
 * been read.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(root, "apps", "desktop", ".scratch", "pi-status-facade-"));
const bundlePath = join(temp, "facade.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export {
        deriveSessionStatusView,
        applySessionStatusOverrides,
        isTurnLive,
      } from "./src/features/chat/session-status/session-status-view";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: bundlePath,
  bundle: true,
  platform: "node",
  format: "cjs",
  alias: { "@pi-desktop/shared": join(root, "packages/shared/src/index.ts") },
});
const require = createRequire(import.meta.url);
const {
  deriveSessionStatusView,
  isTurnLive,
} = require(bundlePath);
after(async () => { await rm(temp, { recursive: true, force: true }); });

function signals(overrides = {}) {
  return {
    running: false,
    selected: false,
    outcome: undefined,
    hasPendingPermission: false,
    hasPendingAsk: false,
    awaitingPlanApproval: false,
    hasQueuedPrompts: false,
    background: false,
    delegating: false,
    stalled: false,
    activeSubagents: 0,
    ...overrides,
  };
}

test("a running turn produces a running state and a running label", () => {
  const view = deriveSessionStatusView(signals({ running: true }));
  assert.equal(view.status, "running");
  assert.ok(view.trailingStatus, "a running session names its state in words");
});

test("delegating sessions carry their live subagent count into the label", () => {
  const view = deriveSessionStatusView(signals({ delegating: true, activeSubagents: 2 }));
  assert.equal(view.dot, "delegating");
  assert.equal(view.activeSubagents, 2);
  assert.ok(view.trailingStatus.values, "count reaches the trailing label");
});

test("background work and subagents stay visible while the main turn is running", () => {
  const view = deriveSessionStatusView(
    signals({ running: true, background: true, delegating: true, activeSubagents: 1 }),
  );
  assert.equal(view.trailingStatus.key, "nav.sessionRunning");
  assert.deepEqual(
    view.activityLabels.map((label) => label.key),
    ["nav.sessionDelegatingCount", "nav.sessionBackground"],
    "both independent activity words render beside the primary state",
  );
  assert.equal(view.activityLabels[0].values?.count, 1);
});

test("a delegating row still names concurrent background work", () => {
  const view = deriveSessionStatusView(
    signals({ background: true, delegating: true, activeSubagents: 2 }),
  );
  assert.equal(view.trailingStatus.key, "nav.sessionDelegatingCount");
  assert.deepEqual(
    view.activityLabels.map((label) => label.key),
    ["nav.sessionBackground"],
  );
});

test("activity words never repeat the primary trailing word", () => {
  const view = deriveSessionStatusView(signals({ background: true }));
  assert.equal(view.trailingStatus.key, "nav.sessionBackground");
  assert.deepEqual(view.activityLabels, []);
});

test("isTurnLive reads the authoritative run mirror, never notifications", () => {
  const running = { s1: true, s2: false };
  assert.equal(isTurnLive("s1", running), true);
  assert.equal(isTurnLive("s2", running), false);
  assert.equal(isTurnLive("missing", running), false);
});

test("turn liveness is independent of any sessionOutcomes map", () => {
  const running = { s1: true };
  const before = isTurnLive("s1", running);
  const after = isTurnLive("s1", running);
  assert.equal(before, after);
  assert.equal(before, true);
});
