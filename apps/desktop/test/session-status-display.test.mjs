/**
 * END-STATE DISPLAY TEST — the acceptance test for the whole port.
 *
 * For each state we inject SYNTHETIC BOTTOM-LEVEL SIGNALS (the same fields the
 * sidebar reads from its stores) into the resolver, then server-render the real
 * SessionStatusDot component and assert the markup the user actually sees:
 * the CSS class that paints the dot, its role, and its accessible label.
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
const temp = await mkdtemp(join(scratch, "pi-status-display-"));
const bundlePath = join(temp, "display.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export { resolveDotState, usesNewDot } from "./src/lib/sidebar-dot-resolution";
      export { SessionStatusDot } from "./src/components/SessionStatusDot";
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
const { resolveDotState, usesNewDot, SessionStatusDot } = require(bundlePath);
after(async () => { await rm(temp, { recursive: true, force: true }); });

const labels = {
  backgroundRunning: "Background job",
  delegatingSubagents: "2 subagents",
  draftSession: "Draft",
  finishedUnread: "Finished — unread",
  needsInput: "Needs your input",
  sessionRunning: "In progress",
  waitingForAnswer: "Waiting for your answer",
};

/** Inject bottom-level signals and render exactly what the browser would show. */
function displayFor(signals) {
  const state = resolveDotState(signals);
  const html = renderToStaticMarkup(
    createElement(SessionStatusDot, { state, labels }),
  );
  return { state, html, usesNew: usesNewDot(signals) };
}

/** Synthetic signal fixtures — one per state the model can paint. */
const cases = [
  {
    name: "pending permission → needs-input (amber, status role)",
    signals: { hasPendingPermission: true },
    expectState: "needs-input",
    expectClass: "session-dot--needs-input",
    expectAria: labels.needsInput,
    expectNew: false,
  },
  {
    name: "pending ask → needs-input",
    signals: { hasPendingAsk: true },
    expectState: "needs-input",
    expectClass: "session-dot--needs-input",
    expectAria: labels.needsInput,
    expectNew: false,
  },
  {
    name: "plan approval → needs-input",
    signals: { awaitingPlanApproval: true },
    expectState: "needs-input",
    expectClass: "session-dot--needs-input",
    expectAria: labels.needsInput,
    expectNew: false,
  },
  {
    name: "running turn → working (filled accent)",
    signals: { running: true },
    expectState: "working",
    expectClass: "session-dot--working",
    expectAria: labels.sessionRunning,
    expectNew: false,
  },
  {
    name: "running background task after turn → background (hollow muted)",
    signals: { background: true },
    expectState: "background",
    expectClass: "session-dot--background",
    expectAria: labels.backgroundRunning,
    expectNew: true,
  },
  {
    name: "live subagent → delegating (dashed accent ring)",
    signals: { delegating: true },
    expectState: "delegating",
    expectClass: "session-dot--delegating",
    expectAria: labels.delegatingSubagents,
    expectNew: true,
  },
  {
    name: "stalled turn → stalled (hollow accent)",
    signals: { running: true, stalled: true },
    expectState: "stalled",
    expectClass: "session-dot--stalled",
    expectAria: labels.sessionRunning,
    expectNew: true,
  },
  {
    name: "unseen outcome → unread (green)",
    signals: { hasUnreadOutcome: true },
    expectState: "unread",
    expectClass: "session-dot--unread",
    expectAria: labels.finishedUnread,
    expectNew: false,
  },
  {
    name: "no signals → idle (smallest faint mark)",
    signals: {},
    expectState: "idle",
    expectClass: "session-dot--idle",
    expectAria: null,
    expectNew: false,
  },
  {
    name: "permission outranks background — amber wins over new dot",
    signals: { hasPendingPermission: true, background: true },
    expectState: "needs-input",
    expectClass: "session-dot--needs-input",
    expectAria: labels.needsInput,
    expectNew: false,
  },
  {
    name: "running outranks background — working wins over new dot",
    signals: { running: true, background: true },
    expectState: "working",
    expectClass: "session-dot--working",
    expectAria: labels.sessionRunning,
    expectNew: false,
  },
];

for (const c of cases) {
  test(c.name, () => {
    const { state, html, usesNew } = displayFor(c.signals);
    assert.equal(state, c.expectState);
    assert.equal(usesNew, c.expectNew);
    assert.ok(html.includes(c.expectClass), `rendered dot carries ${c.expectClass}: ${html}`);
    assert.ok(html.includes('class="session-dot '), "rendered through the single primitive");
    if (c.expectAria) {
      assert.ok(html.includes(`aria-label="${c.expectAria}"`), `aria label present: ${html}`);
    }
  });
}

test("the status role marks only the states that need a person or carry live work", () => {
  const needs = displayFor({ hasPendingPermission: true });
  assert.ok(needs.html.includes('role="status"'));
  const idle = displayFor({});
  assert.ok(!idle.html.includes('role="status"'), "idle is not announced as status");
});
