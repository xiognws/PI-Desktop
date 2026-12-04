import assert from "node:assert/strict";
import test from "node:test";
import {
  HISTORY_REVEAL_THRESHOLD_PX,
  TRANSCRIPT_REPIN_THRESHOLD_PX,
  TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS,
  isHistoryRevealPosition,
  isHistoryPrefetchPosition,
  isRecentScrollGesture,
  reduceTranscriptScroll,
  transcriptHasLayout,
} from "../src/lib/transcript-scroll.ts";

function update(overrides = {}) {
  return reduceTranscriptScroll({
    previousScrollTop: 500,
    scrollTop: 500,
    scrollHeight: 1_000,
    clientHeight: 500,
    wasPinned: true,
    ...overrides,
  });
}

test("the first small upward scroll releases transcript follow", () => {
  const result = update({ scrollTop: 499 });

  assert.equal(result.movedUp, true);
  assert.equal(result.releasedFollow, true);
  assert.equal(result.pinned, false);
  assert.equal(result.showJump, true);
});

test("layout clamping at the exact bottom preserves transcript follow", () => {
  const result = update({
    previousScrollTop: 500,
    scrollTop: 480,
    scrollHeight: 980,
  });

  assert.equal(result.movedUp, true);
  assert.equal(result.distanceFromBottom, 0);
  assert.equal(result.releasedFollow, false);
  assert.equal(result.pinned, true);
  assert.equal(result.showJump, false);
});

test("content growth cannot re-pin a manually released transcript", () => {
  const result = update({
    previousScrollTop: 499,
    scrollTop: 499,
    scrollHeight: 1_008,
    wasPinned: false,
  });

  assert.equal(result.distanceFromBottom, 9);
  assert.equal(result.pinned, false);
});

test("scrolling down near the bottom resumes transcript follow", () => {
  const result = update({
    previousScrollTop: 450,
    scrollTop: 500 - TRANSCRIPT_REPIN_THRESHOLD_PX + 1,
    wasPinned: false,
  });

  assert.equal(result.movedDown, true);
  assert.equal(result.pinned, true);
  assert.equal(result.showJump, false);
});

test("programmatic downward scrolling keeps existing follow mode pinned", () => {
  const result = update({
    previousScrollTop: 200,
    scrollTop: 250,
  });

  assert.equal(result.movedDown, true);
  assert.equal(result.pinned, true);
  assert.equal(result.showJump, false);
});

test("jump control stays visible while an unpinned transcript is away from bottom", () => {
  const result = update({
    previousScrollTop: 420,
    scrollTop: 421,
    wasPinned: false,
  });

  assert.equal(result.pinned, false);
  assert.equal(result.showJump, true);
});

test("a scroll event that follows user input is a gesture", () => {
  assert.equal(isRecentScrollGesture(100, 99), true);
  assert.equal(
    isRecentScrollGesture(
      TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS,
      0,
    ),
    true,
  );
});

test("a scroll event without recent user input is not a gesture", () => {
  assert.equal(
    isRecentScrollGesture(
      TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS + 1,
      0,
    ),
    false,
  );
  assert.equal(isRecentScrollGesture(100, -Infinity), false);
});

test("a collapsed scroller has no layout", () => {
  assert.equal(transcriptHasLayout({ scrollHeight: 0, clientHeight: 0 }), false);
  assert.equal(transcriptHasLayout({ scrollHeight: 800, clientHeight: 0 }), false);
  assert.equal(transcriptHasLayout({ scrollHeight: 800, clientHeight: 400 }), true);
});

test("a collapsed scroller is not a history-reveal position", () => {
  assert.equal(
    isHistoryRevealPosition({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }),
    false,
  );
});

test("a pinned overflowing transcript does not page from a stale zero offset", () => {
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 4_000, clientHeight: 800 },
      true,
    ),
    false,
  );
});

test("an underfilled pinned tail still reveals earlier history", () => {
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 400, clientHeight: 800 },
      true,
    ),
    true,
  );
});

test("an unpinned transcript at the top reveals earlier history", () => {
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: HISTORY_REVEAL_THRESHOLD_PX, scrollHeight: 4_000, clientHeight: 800 },
      false,
    ),
    true,
  );
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: HISTORY_REVEAL_THRESHOLD_PX + 1, scrollHeight: 4_000, clientHeight: 800 },
      false,
    ),
    false,
  );
});

test("a one-pixel overflow is not a pinned overflowing transcript", () => {
  // The overflow test is deliberately slack by one pixel: a fractional layout
  // can leave a single pixel that no scroll event can retire, and a pinned
  // transcript there is genuinely at its own top.
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 801, clientHeight: 800 },
      true,
    ),
    true,
  );
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 802, clientHeight: 800 },
      true,
    ),
    false,
  );
});

test("a pinned overflowing transcript is suppressed anywhere in the band", () => {
  // The suppression is about the offset being stale, not about it being zero:
  // the caller passes `pinned` only for an offset its own event did not produce.
  assert.equal(
    isHistoryRevealPosition(
      {
        scrollTop: HISTORY_REVEAL_THRESHOLD_PX,
        scrollHeight: 900,
        clientHeight: 800,
      },
      true,
    ),
    false,
  );
  assert.equal(
    isHistoryRevealPosition(
      {
        scrollTop: HISTORY_REVEAL_THRESHOLD_PX + 1,
        scrollHeight: 900,
        clientHeight: 800,
      },
      true,
    ),
    false,
  );
});

test("history prefetch begins within three viewports but stays bounded", () => {
  const box = { scrollTop: 1600, scrollHeight: 10000, clientHeight: 800 };
  assert.equal(isHistoryPrefetchPosition(box), true);
  assert.equal(isHistoryPrefetchPosition({ ...box, scrollTop: 2401 }), false);
  assert.equal(isHistoryPrefetchPosition({ ...box, clientHeight: 2000, scrollTop: 2401 }), false);
  assert.equal(isHistoryPrefetchPosition(box, true), false);
  assert.equal(isHistoryPrefetchPosition({ ...box, clientHeight: 0 }), false);
});

test("fast upward travel prefetches before the fixed three-screen band", () => {
  const geometry = { scrollTop: 4000, scrollHeight: 20000, clientHeight: 800 };
  assert.equal(isHistoryPrefetchPosition(geometry, false, { upwardSpeed: 12, latencyMs: 300 }), true);
  assert.equal(isHistoryPrefetchPosition(geometry, false, { upwardSpeed: 0, latencyMs: 300 }), false);
  assert.equal(isHistoryPrefetchPosition(geometry, true, { upwardSpeed: 12, latencyMs: 300 }), false);
});

test("adaptive prefetch uses read latency but remains finitely bounded", () => {
  const geometry = { scrollTop: 6000, scrollHeight: 30000, clientHeight: 800 };
  assert.equal(isHistoryPrefetchPosition(geometry, false, { upwardSpeed: 10, latencyMs: 100 }), false);
  assert.equal(isHistoryPrefetchPosition(geometry, false, { upwardSpeed: 10, latencyMs: 600 }), true);
  assert.equal(isHistoryPrefetchPosition({ ...geometry, scrollTop: 10000 }, false,
    { upwardSpeed: 1000, latencyMs: 10000 }), false);
  assert.equal(isHistoryPrefetchPosition({ ...geometry, clientHeight: 0 }, false,
    { upwardSpeed: 1000, latencyMs: 10000 }), false);
});

test("native anchoring covers the read, the follow writer covers the tail", async () => {
  // A row under `content-visibility: auto` reports an estimate until it is laid
  // out. While the reader owns the viewport nothing compensates for that flip
  // except native anchoring; while follow is pinned the writer owns scrollTop
  // and anchoring would pull against it every frame of a growing turn.
  const { readFileSync } = await import("node:fs");
  const styles = readFileSync(new URL("../src/styles/chat-shell.css", import.meta.url), "utf8");
  const component = readFileSync(
    new URL("../src/features/chat/transcript/ChatTranscript.tsx", import.meta.url),
    "utf8",
  );
  assert.match(styles, /\.thread-scroll\[data-follow="false"\] \{\s*overflow-anchor: auto;/);
  assert.match(styles, /\.thread-scroll\[data-follow="true"\] \{\s*overflow-anchor: none;/);
  assert.match(component, /data-follow=\{showJump && !loadingOlder \? "false" : "true"\}/);
});

test("a history hold never writes a jump larger than the viewport", async () => {
  // Restoring a held text anchor is a sub-viewport nudge. A row that has not
  // been laid out yet (or a rect the browser could not measure) yields a delta
  // of a whole screen, and writing it is the "it jumped far back" report.
  const { readFileSync } = await import("node:fs");
  const hook = readFileSync(
    new URL("../src/features/chat/transcript/hooks/useTranscriptHistoryPaging.ts", import.meta.url),
    "utf8",
  );
  assert.match(hook, /const nudge =\n?\s*Number\.isFinite\(delta\) && rect\.height > 0 && Math\.abs\(delta\) <= scroller\.clientHeight;/);
  assert.match(hook, /else if \(!nudge\) \{\s*held\.point = contentPoint\(scroller, content, held\.position\);/);
});

test("one writer owns the position, chosen by who is reading", async () => {
  // Native anchoring holds the reader's text inside the frame; the app's hold is
  // a second writer on the same scrollTop and it measured with a forced layout on
  // every scroll event, which is the stutter while a turn streams.
  const { readFileSync } = await import("node:fs");
  const paging = readFileSync(
    new URL("../src/features/chat/transcript/hooks/useTranscriptHistoryPaging.ts", import.meta.url),
    "utf8",
  );
  const scroll = readFileSync(
    new URL("../src/features/chat/transcript/hooks/useTranscriptScroll.ts", import.meta.url),
    "utf8",
  );
  assert.match(paging, /const browserOwnsPosition = useCallback\(\s*\(\) => holdRef\.current === null && callbacks\.current\.isReaderOwned\(\),/);
  // Both entry points bail out before any measurement or write.
  assert.equal((paging.match(/if \(browserOwnsPosition\(\)\) \{/g) ?? []).length, 2);
  assert.match(paging, /if \(browserOwnsPosition\(\)\) \{\s*readingRef\.current = null;\s*return false;/);
  assert.match(scroll, /isReaderOwned: \(\) => !pinnedRef\.current,/);
});

test("the reading bookmark is one hit test, not a scan of every row", async () => {
  // `captureTranscriptReadingPosition` runs on every scroll event and on every
  // streaming delta's resize. Scanning the mounted rows cost a rect per row ahead
  // of the reader; the row at the top edge is a single hit test.
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/lib/transcript-reading-position.ts", import.meta.url), "utf8");
  assert.match(source, /function visibleRowAtPoint\(/);
  assert.match(source, /const hit = visibleRowAtPoint\(content, viewport\);\s*if \(hit\) \{/);
  // The scan stays as the fallback for documents without a hit test.
  assert.match(source, /for \(const selector of \["\[data-message-id\]", "\[data-minimap-id\]"\]\) \{/);
});
