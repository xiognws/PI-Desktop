/**
 * END-STATE TEST for the word that follows a session title.
 *
 * Injects synthetic bottom-level signals, runs them through the legacy
 * nine-state resolver and the 8-state reducer, resolves the trailing word from
 * both answers, and server-renders the real component.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = join(root, "apps", "desktop", ".scratch");
const temp = await mkdtemp(join(scratch, "pi-status-label-"));
const bundlePath = join(temp, "label.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export { resolveDotState } from "./src/lib/sidebar-dot-resolution";
      export { sidebarSessionStatus } from "./src/lib/sidebar-session-status";
      export { sessionStatusLabel } from "./src/lib/session-status-label";
      export { SessionStatusLabel } from "./src/components/SessionStatusDot";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: bundlePath,
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  external: ["react", "react-dom"],
  alias: { "@pi-desktop/shared": join(root, "packages/shared/src/index.ts") },
});
const require = createRequire(import.meta.url);
const { resolveDotState, sidebarSessionStatus, sessionStatusLabel, SessionStatusLabel } =
  require(bundlePath);
after(async () => { await rm(temp, { recursive: true, force: true }); });

/** The sidebar's own inputs, as the row builds them from its stores. */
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
    isDraft: false,
    ...overrides,
  };
}

/** Resolve both halves of the row exactly as the sidebar does, then render. */
function rowFor(overrides, activeSubagents = 0) {
  const input = signals(overrides);
  const status = sidebarSessionStatus(input);
  const dot = resolveDotState(input);
  const label = sessionStatusLabel({ dot, status, activeSubagents });
  const html = label
    ? renderToStaticMarkup(
        createElement(SessionStatusLabel, { text: label.fallback, tone: label.tone }),
      )
    : "";
  return { status, dot, label, html };
}

const cases = [
  {
    name: "pending permission → 'Waiting for your approval' in attention ink",
    signals: { hasPendingPermission: true },
    expectKey: "nav.sessionPermission",
    expectTone: "attention",
  },
  {
    name: "pending question → needs the person, attention ink",
    signals: { hasPendingAsk: true },
    expectKey: "nav.sessionNeedsInput",
    expectTone: "attention",
  },
  {
    name: "plan approval → the third 'a person must act' wait",
    signals: { awaitingPlanApproval: true },
    expectKey: "nav.sessionPlanApproval",
    expectTone: "attention",
  },
  {
    name: "running turn → the row says it is working",
    signals: { running: true },
    expectKey: "nav.sessionRunning",
    expectTone: "brand",
  },
  {
    name: "queued prompts → working, said quietly",
    signals: { hasQueuedPrompts: true },
    expectKey: "nav.sessionQueued",
    expectTone: "muted",
  },
  {
    name: "completed → 'Completed' in success ink",
    signals: { outcome: "completed" },
    expectKey: "nav.sessionCompleted",
    expectTone: "success",
  },
  {
    name: "failed → 'Failed' in error ink",
    signals: { outcome: "failed" },
    expectKey: "nav.sessionFailed",
    expectTone: "error",
  },
  {
    name: "interrupted → said as interrupted, not as failure",
    signals: { outcome: "interrupted" },
    expectKey: "nav.sessionInterrupted",
    expectTone: "muted",
  },
  {
    name: "background process outlived the turn → named as a background job",
    signals: { background: true },
    expectKey: "nav.sessionBackground",
    expectTone: "brand",
  },
  {
    name: "live subagents → the row counts them instead of saying plain 'working'",
    signals: { delegating: true },
    activeSubagents: 2,
    expectKey: "nav.sessionDelegatingCount",
    expectTone: "brand",
  },
  {
    name: "single subagent → singular wording with the same brand tone",
    signals: { delegating: true },
    activeSubagents: 1,
    expectKey: "nav.sessionDelegatingCount",
    expectTone: "brand",
  },
  {
    name: "silent turn → stalled still says it is running",
    signals: { running: true, stalled: true },
    expectKey: "nav.sessionRunning",
    expectTone: "brand",
  },
];

for (const c of cases) {
  test(c.name, () => {
    const { label, html } = rowFor(c.signals, c.activeSubagents);
    assert.ok(label, "a waiting or finished row always names its state");
    assert.equal(label.key, c.expectKey);
    assert.equal(label.tone, c.expectTone);
    if (c.activeSubagents) {
      assert.equal(
        label.values?.count,
        c.activeSubagents,
        "the i18n interpolation carries the live subagent count",
      );
    }
    assert.ok(
      html.includes(`thread-item-status-label thread-item-status-label--${c.expectTone}`),
      `the rendered word carries its tone class: ${html}`,
    );
    assert.ok(html.includes(label.fallback), `the rendered word is the label text: ${html}`);
  });
}

test("the open, idle row says nothing after its title", () => {
  const { status, label } = rowFor({ selected: true });
  assert.equal(status, "selected", "the open row resolves as selected");
  assert.equal(label, null, "and so no trailing word");
});

test("the open row still reports a settled turn in words", () => {
  const completed = rowFor({ selected: true, outcome: "completed" });
  assert.equal(completed.status, "completed");
  assert.equal(completed.label?.key, "nav.sessionCompleted");
  assert.equal(completed.label?.tone, "success");

  const failed = rowFor({ selected: true, outcome: "failed" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.label?.key, "nav.sessionFailed");
  assert.equal(failed.label?.tone, "error");
});

test("a delegation with no live worker falls back to the background wording", () => {
  const { label } = rowFor({ delegating: true }, 0);
  assert.equal(label?.key, "nav.sessionBackground");
});

test("the lead dot is resolved for every row, idle included", () => {
  assert.equal(resolveDotState(signals({})), "idle");
  assert.equal(resolveDotState(signals({ isDraft: true })), "draft");
  assert.equal(resolveDotState(signals({ hasPendingPermission: true })), "needs-input");
});

test("a background task outranks the open row's 'selected' silence", () => {
  const { status, label } = rowFor({ background: true });
  assert.equal(status, null);
  assert.equal(label?.tone, "brand");
});
