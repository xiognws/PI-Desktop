import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { transcriptRevealOwnership } = await import(
  "../src/lib/transcript-reading-position.ts"
);

const bookmark = (pinned) => ({
  pinned,
  messageId: "m1",
  offset: 24,
  scrollTop: 480,
  windowSize: 20,
});
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("an unpinned bookmark owns a reveal even when follow still reads pinned", () => {
  assert.equal(
    transcriptRevealOwnership(bookmark(false), false, true),
    "reading-position",
  );
});

test("a pending restore owns the reveal", () => {
  assert.equal(transcriptRevealOwnership(undefined, true, true), "reading-position");
});

test("a pinned pane without a bookmark bottoms", () => {
  assert.equal(transcriptRevealOwnership(undefined, false, true), "pinned");
});

test("an unpinned pane without a bookmark reapplies its retained offset", () => {
  assert.equal(transcriptRevealOwnership(undefined, false, false), "retained");
  assert.equal(transcriptRevealOwnership(bookmark(true), false, false), "retained");
});

test("both transcript hooks route the reveal edge to the live tail", async () => {
  const [readingHook, scrollHook] = await Promise.all([
    read("../src/hooks/use-transcript-reading-position.ts"),
    read("../src/features/chat/transcript/hooks/useTranscriptScroll.ts"),
  ]);
  // Entering a session always lands on the newest turn: neither hook may claim
  // a reveal on behalf of a stored bookmark, nor restore it into the viewport.
  assert.doesNotMatch(readingHook, /pendingRef\.current = bookmark/);
  assert.doesNotMatch(readingHook, /pinnedRef\.current = false/);
  assert.match(readingHook, /if \(visible && !wasVisibleRef\.current\) \{/);
  assert.doesNotMatch(scrollHook, /transcriptRevealOwnership\(/);
  assert.match(scrollHook, /pinnedRef\.current = true;[\s\S]*?scrollToBottom\(\);/);
  assert.doesNotMatch(scrollHook, /ownership === "reading-position"/);
});
