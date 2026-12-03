import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { slotSsr, propsProbe } from "./helpers/slot-ssr.mjs";
import { summarizeTurnChanges } from "../src/lib/turn-changed-files.ts";
import {
  currentReviewFocusRequest,
  requestReviewFocus,
} from "../src/lib/review-focus-request.ts";

/*
 * The per-turn changed-files summary (issue #1891): a completed turn lists what
 * it changed the way Qoder's "本轮改动" does — one row per file (`path +N −M`),
 * and a row opens in place to that file's numbered diff, with the untouched
 * regions folded to a count. Everything is built from the turn's
 * message-owned review records.
 */

let sequence = 0;

function edit(path, review = {}, overrides = {}) {
  sequence += 1;
  const id = `tool-${sequence}`;
  return {
    id,
    role: "tool",
    content: "",
    status: "complete",
    createdAt: `2026-10-28T00:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
    toolName: "Edit",
    toolCallId: `call-${sequence}`,
    toolStatus: "success",
    toolArgs: { path },
    toolResult: {
      details: {
        root: "workspace",
        review: {
          version: 1,
          snapshotId: `snap-${sequence}`,
          messageId: id,
          path,
          operation: "edit",
          status: "modified",
          state: "active",
          additions: 1,
          deletions: 1,
          hunks: [],
          reversible: true,
          ...review,
        },
      },
    },
    ...overrides,
  };
}

const contextLine = (text) => ({ type: "context", text });
const addLine = (text) => ({ type: "add", text });
const delLine = (text) => ({ type: "del", text });

/* Two hunks far apart: the first covers new lines 1–3, the second starts at 10,
   so six unchanged lines sit between them. */
const spreadHunks = [
  { header: "@@ -1,3 +1,3 @@", lines: [contextLine("a"), addLine("b"), contextLine("c")] },
  { header: "@@ -10,2 +10,3 @@", lines: [contextLine("x"), addLine("y"), contextLine("z")] },
];

test("one file edited several times is one row with merged counts and status", () => {
  const summary = summarizeTurnChanges([
    edit("src/new.ts", { status: "added", operation: "write", additions: 10, deletions: 0 }),
    edit("src/new.ts", { additions: 3, deletions: 2 }),
    edit("src/app.ts", { additions: 4, deletions: 1 }),
    edit("src/app.ts", { additions: 1, deletions: 0 }),
    edit("src/old.ts", { additions: 2, deletions: 0 }),
    edit("src/old.ts", { status: "deleted", operation: "delete", additions: 0, deletions: 9 }),
  ]);
  assert.deepEqual(
    summary.files.map(({ path, status, additions, deletions, snapshotIds, messages }) => [
      path, status, additions, deletions, snapshotIds.length, messages.length,
    ]),
    [
      ["src/new.ts", "added", 13, 2, 2, 2],
      ["src/app.ts", "modified", 5, 1, 2, 2],
      ["src/old.ts", "deleted", 2, 9, 2, 2],
    ],
  );
  assert.equal(summary.additions, 20);
  assert.equal(summary.deletions, 12);
});

test("rolled-back changes stay listed; a file is rolled back only when every edit is", () => {
  const summary = summarizeTurnChanges([
    edit("a.ts", { state: "rolledBack" }),
    edit("b.ts", { state: "rolledBack" }),
    edit("b.ts"),
  ]);
  assert.deepEqual(
    summary.files.map((file) => [file.path, file.rolledBack]),
    [["a.ts", true], ["b.ts", false]],
  );
});

test("failed, scratch, and non-file tool messages add nothing", () => {
  const summary = summarizeTurnChanges([
    edit("a.ts", {}, { toolStatus: "error" }),
    edit("b.ts", {}, { toolResult: { details: { root: "scratch", review: {} } } }),
    { id: "r", role: "tool", content: "", createdAt: "", toolName: "Read", toolStatus: "success" },
  ]);
  assert.deepEqual(summary.files, []);
});

test("a focus request carries its snapshots, expansion, and a fresh sequence", () => {
  requestReviewFocus([], { expand: true });
  const before = currentReviewFocusRequest();
  requestReviewFocus(["s1", "s2"], { expand: true });
  const first = currentReviewFocusRequest();
  assert.deepEqual(first.snapshotIds, ["s1", "s2"]);
  assert.equal(first.expand, true);
  assert.notEqual(first, before, "an empty request is ignored, a real one replaces it");
  requestReviewFocus(["s1"], { expand: false });
  assert.ok(currentReviewFocusRequest().seq > first.seq);
});

function turnMessages(tools, replyOverrides = {}) {
  return [
    { id: "u1", role: "user", content: "fix it", status: "complete", createdAt: "2026-10-28T00:00:00.000Z" },
    ...tools,
    {
      id: "a-reply",
      role: "assistant",
      content: "Done.",
      status: "complete",
      createdAt: "2026-10-28T00:01:00.000Z",
      ...replyOverrides,
    },
  ];
}

async function renderer(t) {
  const ssr = await slotSsr(t);
  const { AssistantTurn } = await ssr.load("/src/features/chat/transcript/AssistantTurn.tsx");
  const { TurnChangesCard } = await ssr.load(
    "/src/features/chat/transcript/TurnChangesCard.tsx",
  );
  const { buildTranscriptEntries } = await ssr.load("/src/lib/assistant-turns.ts");
  const turnOf = (messages) =>
    buildTranscriptEntries(messages).entries.find((entry) => entry.kind === "assistant-turn");
  return {
    ...ssr,
    turn: (messages, props = {}) =>
      ssr.render(createElement(AssistantTurn, { entry: turnOf(messages), isActive: false, ...props })),
    card: (tools, props = {}) => ssr.render(createElement(TurnChangesCard, { tools, ...props })),
  };
}

test("a finished turn lists its changes in the answer body, not a hover entry", async (t) => {
  const ssr = await renderer(t);
  ssr.register("demo.a", { slot: "entryExtra", component: propsProbe("extra") });
  const tools = [
    edit("src/a.ts", { status: "added", operation: "write", additions: 19, deletions: 0 }),
    edit("src/b.ts", { additions: 12, deletions: 4 }),
  ];
  const html = ssr.turn(turnMessages(tools));
  const cardAt = html.indexOf('<section class="turn-changes-card"');
  assert.ok(cardAt >= 0, "the changes block renders in the answer body");
  assert.ok(html.indexOf("turn-changes-action") === -1, "the old hover chip is gone");
  assert.match(html, /Changes this turn/);
  assert.match(html, /\+31/);
  assert.match(html, /−4/);
});

test("the card is one collapsed row per file, each routed to Review", async (t) => {
  const ssr = await renderer(t);
  const html = ssr.card([
    edit("src/new.ts", { status: "added", operation: "write", additions: 10, deletions: 0 }),
    edit("src/app.ts", { additions: 4, deletions: 1 }),
    edit("src/old.ts", { status: "deleted", operation: "delete", additions: 0, deletions: 9 }),
  ]);
  assert.match(html, /<section class="turn-changes-card" aria-label="Files changed this turn">/);
  assert.match(html, /Changes this turn/);
  assert.match(html, /class="turn-changes-files"/);
  assert.equal((html.match(/class="turn-changes-file[ "]/g) ?? []).length, 3);
  assert.match(html, /data-status="added"/);
  assert.match(html, /data-status="modified"/);
  assert.match(html, /data-status="deleted"/);
  // Collapsed on first paint: no diff body, and each row advertises the toggle.
  assert.doesNotMatch(html, /turn-changes-file-body/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-label="Show Added changes for [^"]*new\.ts \(10 additions, 0 deletions\)"/);
  // The trailing shortcut opens the file in the Review panel.
  assert.match(html, /aria-label="Open Added changes for [^"]*new\.ts in Review \(10 additions, 0 deletions\)"/);
});

test("opening a row renders the numbered diff with untouched regions folded", async (t) => {
  const ssr = await renderer(t);
  const html = ssr.card(
    [edit("src/app.ts", { additions: 2, deletions: 0, hunks: spreadHunks })],
    { defaultOpenPath: "src/app.ts" },
  );
  assert.match(html, /class="turn-changes-file open"/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /aria-label="Hide Modified changes for [^"]*app\.ts \(2 additions, 0 deletions\)"/);
  assert.match(html, /turn-changes-file-body/);
  // Numbered gutter rows, not the sign-only presentation.
  assert.match(html, /class="review-line-number"/);
  // Six unchanged lines sit between the two hunks.
  assert.match(html, /6 unchanged lines/);
  // The card owns its own Copy action over the combined diff.
  assert.match(html, /class="review-change-copy/);
});

test("a rolled-back row reads struck through and keeps its state in the label", async (t) => {
  const ssr = await renderer(t);
  const html = ssr.card([edit("src/a.ts", { state: "rolledBack" })]);
  assert.match(html, /data-rolled-back="true"/);
  assert.match(html, /aria-label="Show Modified changes for [^"]*a\.ts[^"]*· Rolled back"/);
});

test("every changed file is listed, however many there are", async (t) => {
  const ssr = await renderer(t);
  const many = ssr.card(Array.from({ length: 15 }, (_, index) =>
    edit(`pkg/dir${index % 3}/file${index}.ts`, { additions: 2, deletions: 1 })));
  assert.equal((many.match(/class="turn-changes-file[ "]/g) ?? []).length, 15);
  assert.match(many, /15 files/);
  assert.match(many, /\+30/);
  assert.match(many, /−15/);
});

test("the block is absent for a turn without file writes", async (t) => {
  const ssr = await renderer(t);
  assert.doesNotMatch(ssr.turn(turnMessages([])), /turn-changes-card/);
  assert.doesNotMatch(ssr.card([]), /turn-changes-card/);
});

test("the card stays borderless and the Review tab honors focus requests", async () => {
  const css = await readFile(new URL("../src/styles/turn-changes.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /^\s*border(-top|-bottom|-left|-right)?\s*:/m);
  assert.doesNotMatch(css, /box-shadow/);
  assert.match(css, /\.turn-changes-card \{[\s\S]*?background: var\(--ds-tile\)/);
  const reviewTab = await readFile(
    new URL("../src/components/workpanel/ReviewTab.tsx", import.meta.url),
    "utf8",
  );
  assert.match(reviewTab, /useReviewFocusRequest\(\)/);
  assert.match(reviewTab, /openRequest=\{/);
  const historyPanel = await readFile(
    new URL("../src/components/workpanel/ReviewHistoryPanel.tsx", import.meta.url),
    "utf8",
  );
  assert.match(reviewTab, /scrollReviewToAnchor\(\s*scrollRef\.current,/);
  assert.match(historyPanel, /scrollReviewToAnchor\(\s*scroller\.current,/);
  assert.doesNotMatch(reviewTab, /scrollIntoView/);
  assert.doesNotMatch(historyPanel, /scrollIntoView/);
});

test("an opened diff scrolls inside a bounded box instead of growing the turn", async () => {
  const css = await readFile(new URL("../src/styles/turn-changes.css", import.meta.url), "utf8");
  // Long lines stay on one line inside the box; wrapping them into a second
  // column is what made a wide diff unreadable.
  assert.match(
    css,
    /\.turn-changes-file-body \.review-change-diff \{[\s\S]*?max-height: min\(50vh, 28rem\)[\s\S]*?overflow: auto/,
  );
  assert.match(
    css,
    /\.turn-changes-file-body \.review-change-diff \.diff-line-text \{[\s\S]*?white-space: pre[\s\S]*?overflow-wrap: normal/,
  );
  // The Copy action stays outside that box, so it is always reachable.
  const actions = css.match(/\.turn-changes-file-actions \{([^}]*)\}/)?.[1];
  assert.ok(actions);
  assert.doesNotMatch(actions, /position: sticky/);
});

test("the row reads as one target and the path carries the hierarchy", async () => {
  const css = await readFile(new URL("../src/styles/turn-changes.css", import.meta.url), "utf8");
  // The Review shortcut only appears when the row is hovered or focused; touch
  // devices keep it visible.
  assert.match(
    css,
    /\.turn-changes-file-head:hover \.turn-changes-open,[\s\S]*?\.turn-changes-open:focus-visible \{[\s\S]*?opacity: 1/,
  );
  assert.match(css, /@media \(hover: none\) \{[\s\S]*?\.turn-changes-open \{[\s\S]*?opacity: 1/);
  // The path is the content: primary ink at a step above the small chrome.
  const path = css.match(/\.turn-changes-path \{([^}]*)\}/)?.[1];
  assert.ok(path);
  assert.match(path, /color: var\(--ds-text-primary\)/);
  assert.match(path, /font-size: var\(--text-sm-plus\)/);
  // The unchanged-lines fold is read at muted ink, not below it.
  const gap = css.match(/\.diff-line-gap \{([^}]*)\}/)?.[1];
  assert.ok(gap);
  assert.match(gap, /color: var\(--ds-text-muted\)/);
  // The diff body sits one 12px step in from the row, matching the activity
  // groups instead of a deeper one-off indent.
  const body = css.match(/\.turn-changes-file-body \{([^}]*)\}/)?.[1];
  assert.ok(body);
  assert.match(body, /padding: 4px 0 2px 24px/);
});
