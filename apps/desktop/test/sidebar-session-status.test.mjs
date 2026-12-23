import {
  readStoreModuleSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";
import { loadStylesSync } from "./helpers/styles.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(root, "apps", "desktop", ".scratch", "pi-sidebar-status-"));
const bundlePath = join(temp, "status.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export { latestSessionOutcomes, sidebarSessionStatus } from "./src/lib/sidebar-session-status";
      export { adoptHostRunningSessions } from "./src/lib/running-sessions";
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
const { latestSessionOutcomes, sidebarSessionStatus, adoptHostRunningSessions } =
  require(bundlePath);
after(async () => { await rm(temp, { recursive: true, force: true }); });

function notification(overrides) {
  return {
    id: "notification-1",
    kind: "task.completed",
    sessionId: "session-1",
    sessionTitle: "Session",
    turnId: "turn-1",
    createdAt: "2026-07-27T10:00:00.000Z",
    readAt: null,
    ...overrides,
  };
}

test("keeps the newest unread completed or failed outcome for each session", () => {
  const outcomes = latestSessionOutcomes([
    notification({ id: "latest", kind: "task.completed" }),
    notification({ id: "older", kind: "task.failed" }),
    notification({
      id: "other",
      kind: "task.failed",
      sessionId: "session-2",
    }),
  ]);

  assert.deepEqual(outcomes, {
    "session-1": "completed",
    "session-2": "failed",
  });
});

test("read task notifications leave no sidebar indicator", () => {
  const outcomes = latestSessionOutcomes([
    notification({ id: "latest", readAt: "2026-07-27T10:05:00.000Z" }),
    notification({ id: "older", kind: "task.failed" }),
  ]);

  assert.deepEqual(outcomes, {});
});

test("a turn the app cut off is an interruption, not a failure", () => {
  const outcomes = latestSessionOutcomes([
    notification({ id: "quit", kind: "task.failed", errorCode: "INTERRUPTED_TURN" }),
    notification({
      id: "plan",
      kind: "task.failed",
      errorCode: "PLAN_EXECUTION_INTERRUPTED",
      sessionId: "session-2",
    }),
    notification({
      id: "stop",
      kind: "task.failed",
      errorCode: "TURN_ABORTED",
      sessionId: "session-3",
    }),
    notification({
      id: "boom",
      kind: "task.failed",
      errorCode: "PROVIDER_TRANSPORT",
      sessionId: "session-4",
    }),
  ]);

  assert.deepEqual(outcomes, {
    "session-1": "interrupted",
    "session-2": "interrupted",
    "session-3": "interrupted",
    "session-4": "failed",
  });
});

test("a terminal outcome outranks the selected ring, and work outranks both", () => {
  assert.equal(
    sidebarSessionStatus({ running: true, selected: true, outcome: "failed" }),
    "running",
  );
  assert.equal(
    sidebarSessionStatus({
      running: false,
      selected: true,
      outcome: "failed",
      hasQueuedPrompts: true,
    }),
    "queued",
  );
  assert.equal(
    sidebarSessionStatus({ running: false, selected: true, outcome: "failed" }),
    "failed",
  );
  assert.equal(
    sidebarSessionStatus({ running: false, selected: true, outcome: "completed" }),
    "completed",
  );
  assert.equal(
    sidebarSessionStatus({ running: false, selected: false, outcome: "completed" }),
    "completed",
  );
  assert.equal(sidebarSessionStatus({ running: false, selected: true }), "selected");
  assert.equal(sidebarSessionStatus({ running: false, selected: false }), null);
});

test("every state that blocks on the user outranks the ones that do not", () => {
  assert.equal(
    sidebarSessionStatus({
      running: true,
      selected: true,
      outcome: "completed",
      hasPendingPermission: true,
      hasPendingAsk: true,
      awaitingPlanApproval: true,
      hasQueuedPrompts: true,
    }),
    "permission",
  );
  assert.equal(
    sidebarSessionStatus({
      running: true,
      selected: false,
      hasPendingAsk: true,
      awaitingPlanApproval: true,
    }),
    "ask",
  );
  assert.equal(
    sidebarSessionStatus({ running: true, selected: false, awaitingPlanApproval: true }),
    "plan",
  );
});

test("queued prompts read as work, not as an idle row", () => {
  assert.equal(
    sidebarSessionStatus({ running: false, selected: false, hasQueuedPrompts: true }),
    "queued",
  );
  assert.equal(
    sidebarSessionStatus({ running: true, selected: false, hasQueuedPrompts: true }),
    "running",
  );
  assert.equal(
    sidebarSessionStatus({ running: false, selected: false, outcome: "interrupted" }),
    "interrupted",
  );
});

test("the host list of running turns replaces the renderer's own flags", () => {
  assert.deepEqual(adoptHostRunningSessions(["session-1", "session-2"]), {
    "session-1": true,
    "session-2": true,
  });
  assert.deepEqual(adoptHostRunningSessions([]), {});
  assert.deepEqual(adoptHostRunningSessions(["", "session-1"]), { "session-1": true });
});

test("opening a conversation acknowledges its outcome badge before loading details", () => {
  const sessionSource = readStoreModuleSync("slices/session-slice.ts");
  const catalogSource = readStoreModuleSync("slices/catalog-slice.ts");
  const selectBlock = sessionSource.match(/selectSession: async[\s\S]*?\n    newSession:/)?.[0] ?? "";
  const acknowledgementStart = selectBlock.indexOf(
    "const outcomeAcknowledgement = get().acknowledgeSessionOutcome(id);",
  );
  const detailLoadStart = selectBlock.indexOf(
    "const detailPromise = runtime.loadSessionDetail(id",
  );
  assert.ok(acknowledgementStart >= 0);
  assert.ok(detailLoadStart >= 0);
  assert.ok(
    acknowledgementStart < detailLoadStart,
    "session outcome acknowledgement must start before detail loading",
  );
  assert.match(selectBlock, /await outcomeAcknowledgement/);

  const ackBlock = catalogSource.slice(
    catalogSource.indexOf("acknowledgeSessionOutcome: async"),
  );
  assert.match(ackBlock, /withoutRecordKey\(state\.sessionOutcomes, sessionId\)/);
  assert.match(ackBlock, /markNotificationRead\(item\.id\)/);
});

test("renders semantic, shape-distinct sidebar status indicators", () => {
  const sidebar = fs.readFileSync(
    new URL("../src/components/SidebarSessionRow.tsx", import.meta.url),
    "utf8",
  );
  const styles = loadStylesSync();
  const app = fs.readFileSync(
    new URL("../src/capture/capture-rig.ts", import.meta.url),
    "utf8",
  );
  const main = readMainSourceSync();

  // Every state the dot can show has its own label and its own shape, so no state
  // can borrow another one's meaning.
  for (const key of [
    "sessionPermission",
    "sessionNeedsInput",
    "sessionPlanApproval",
    "sessionRunning",
    "sessionQueued",
    "sessionSelected",
    "sessionInterrupted",
    "sessionFailed",
    "sessionCompleted",
  ]) {
    assert.match(sidebar, new RegExp(key), `missing label key ${key}`);
  }
  assert.match(sidebar, /IconCheck[\s\S]*IconCircleAlert/);
  assert.match(styles, /thread-item-status\.running::before[\s\S]*--ds-warning/);
  assert.match(styles, /thread-item-status\.selected::before[\s\S]*--ds-accent/);
  assert.match(styles, /thread-item-status\.plan::before[\s\S]*--ds-purple/);
  assert.match(styles, /thread-item-status\.queued::before[\s\S]*--ds-text-muted/);
  assert.match(styles, /thread-item-status\.interrupted[\s\S]*--ds-text-muted/);
  assert.match(styles, /thread-item-status\.completed[\s\S]*--ds-success/);
  assert.match(styles, /thread-item-status\.failed[\s\S]*--ds-error/);
  assert.match(
    styles,
    /prefers-reduced-motion: reduce[\s\S]*thread-item-status\.running::before[\s\S]*animation: none/,
  );
  assert.match(
    app,
    /seedSidebarStatuses[\s\S]*runningSessions[\s\S]*sessionOutcomes/,
  );
  assert.match(
    main,
    /PI_DESKTOP_CAPTURE_STATUS_ONLY[\s\S]*prefers-reduced-motion[\s\S]*SIDEBAR_STATUS_PROBE[\s\S]*pi-sidebar-status-/,
  );
});
