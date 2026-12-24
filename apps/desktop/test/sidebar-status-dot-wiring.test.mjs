/**
 * SOURCE-CONTRACT test for the sidebar's status-dot wiring.
 *
 * The row status is reduced by ONE facade
 * (`features/chat/session-status/useSessionStatusViews` +
 * `session-status-view`): Sidebar reads a single `SessionStatusView` per
 * session, and the facade is the place that pulls the global background /
 * delegation / stalled registries and feeds the real signals into the 8-state
 * resolver. The rendering contract (new dot for the states the legacy mark
 * leaves blank, legacy glyph otherwise, trailing word via i18n) lives in
 * SidebarSessionRow.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const sidebar = await readFile(
  fileURLToPath(new URL("../src/components/Sidebar.tsx", import.meta.url)),
  "utf8",
);
const row = await readFile(
  fileURLToPath(new URL("../src/components/SidebarSessionRow.tsx", import.meta.url)),
  "utf8",
);
const hook = await readFile(
  fileURLToPath(
    new URL(
      "../src/features/chat/session-status/useSessionStatusViews.ts",
      import.meta.url,
    ),
  ),
  "utf8",
);
const facade = await readFile(
  fileURLToPath(
    new URL(
      "../src/features/chat/session-status/session-status-view.ts",
      import.meta.url,
    ),
  ),
  "utf8",
);

test("the sidebar reads one facade instead of reassembling row status inline", () => {
  assert.match(
    sidebar,
    /import\s*\{\s*useSessionStatusViews\s*\}\s*from\s*"\.\.\/features\/chat\/session-status\/useSessionStatusViews"/,
    "imports the session-status facade hook",
  );
  assert.match(
    sidebar,
    /const\s+sessionStatusViews\s*=\s*useSessionStatusViews\(\)/,
    "calls the facade once at component level",
  );
  assert.match(
    sidebar,
    /const\s+baseView\s*=\s*sessionStatusViews\.get\(id\)/,
    "reads the view for this row's session id",
  );
  for (const dissolved of [
    "backgroundSessions",
    "delegatingSessions",
    "stalledSessions",
    "delegatingCounts",
  ]) {
    assert.doesNotMatch(
      sidebar,
      new RegExp(`const\\s+${dissolved}\\s*=`),
      `the sidebar no longer gathers ${dissolved} itself`,
    );
  }
});

test("the facade reads the global background / delegation / stalled registries", () => {
  assert.match(
    hook,
    /import\s*\{\s*useBackgroundSessions\s*\}\s*from\s*"\.\.\/background-tasks\/useBackgroundSessions"/,
    "imports the background-session hook",
  );
  assert.match(
    hook,
    /import\s*\{\s*useStalledSessions\s*\}\s*from\s*"\.\.\/turn-liveness\/useStalledSessions"/,
    "imports the stalled-session hook",
  );
  assert.match(hook, /useBackgroundSessions\(\)/, "calls the background hook");
  assert.match(hook, /useStalledSessions\(\)/, "calls the stalled hook");
  assert.match(
    hook,
    /delegatingCountsFromTranscripts\(/,
    "derives the live subagent counts from retained transcripts",
  );
  assert.match(
    hook,
    /isTurnLive\(sessionId,\s*runningSessions\)/,
    "uses the authoritative runningSessions signal for delegation liveness",
  );
});

test("the facade feeds the real signals into the 8-state resolver", () => {
  assert.match(facade, /resolveDotState\(dotInputs\)/, "resolves a dot state per row");
  assert.match(
    facade,
    /usesNewDot\(dotInputs\)/,
    "asks whether the new primitive applies",
  );
  assert.match(
    facade,
    /background:\s*input\.background/,
    "maps the background registry onto this row",
  );
  assert.match(
    facade,
    /delegating:\s*input\.delegating/,
    "maps the delegation view onto this row",
  );
  assert.match(
    facade,
    /stalled:\s*input\.stalled/,
    "maps the silence view onto this row",
  );
  for (const signal of [
    "running",
    "hasPendingPermission",
    "hasPendingAsk",
    "awaitingPlanApproval",
    "hasQueuedPrompts",
  ]) {
    assert.match(
      facade,
      new RegExp(`${signal}:\\s*input\\.${signal}`),
      `${signal} still feeds the resolver`,
    );
  }
});

test("the lead mark is always present: the new dot covers the rows the legacy mark leaves blank", () => {
  assert.match(
    facade,
    /const\s+leadDot\s*=\s*newDot\s*\|\|\s*status\s*===\s*null/,
    "the 8-state dot takes over every row the legacy nine-state mark renders nothing for",
  );
  assert.match(
    row,
    /\{\s*leadDot\s*\?\s*\(/,
    "the primitive renders on that answer",
  );
  assert.match(
    row,
    /<span className="thread-item-status">\s*<SessionStatusDot/,
    "the dot renders inside the existing absolute lead slot",
  );
  assert.match(
    row,
    /\)\s*:\s*status\s*\?\s*\(/,
    "every legacy state still renders through the legacy mark",
  );
  assert.match(
    row,
    /import\s*\{\s*SessionStatusDot,\s*SessionStatusLabel\s*\}\s*from\s*"\.\/SessionStatusDot"/,
    "imports the single render primitive",
  );
});

test("the row names its state after the title, from the same resolved signals", () => {
  assert.match(
    facade,
    /sessionStatusLabel\(\{[\s\S]*?dot,[\s\S]*?activeSubagents:\s*input\.activeSubagents/,
    "the trailing word gets this row's live subagent count",
  );
  assert.match(
    row,
    /<span className="thread-item-title">[\s\S]*?<\/span>\s*\{trailingStatus \? \(\s*<SessionStatusLabel/,
    "and renders directly after the session title",
  );
  assert.match(
    row,
    /text=\{t\(trailingStatus\.key, \{[\s\S]*?\.\.\.trailingStatus\.values[\s\S]*?\}\)\}/,
    "the word goes through i18n with the interpolated subagent count",
  );
  assert.match(
    facade,
    /sessionActivityLabels\(\{[\s\S]*?trailingStatus,[\s\S]*?background:\s*input\.background,[\s\S]*?activeSubagents:\s*input\.activeSubagents/,
    "the facade derives independent activity words beside the primary state",
  );
  assert.match(
    row,
    /\{activityLabels\.map\(\(label\) => \([\s\S]*?<SessionStatusLabel[\s\S]*?text=\{t\(label\.key,/,
    "every concurrent activity word renders through the same label primitive",
  );
});
