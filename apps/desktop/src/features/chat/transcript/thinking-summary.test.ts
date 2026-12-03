import { describe, expect, test } from "vitest";
import {
  THINKING_SUMMARY_LIMIT,
  ThinkingSummaryTracker,
  projectThinkingSummary,
  thinkingPlainText,
  thinkingSettleBoundary,
  thinkingSummary,
} from "./thinking-summary";

describe("thinking summary projection", () => {
  test("drops markdown marks but keeps the words", () => {
    expect(thinkingPlainText("## Plan\n\n- **check** the `outbox` [note](x.md)\n")).toBe(
      "Plan\n\ncheck the outbox note",
    );
  });

  test("keeps fenced code bodies and strips html", () => {
    // Qoder keeps the fence body and the line breaks around it (`uc1`).
    expect(thinkingPlainText("see:\n```ts\nconst a = 1;\n```\n<span>x</span>")).toBe(
      "see:\nconst a = 1;\nx",
    );
  });

  test("flattens table rows to their cells", () => {
    // The separator line loses its cells but keeps its line break, exactly as
    // `uc1` leaves it; the projection is what collapses it to one line.
    expect(thinkingPlainText("| a | b |\n| --- | --- |\n| 1 | 2 |")).toBe("a  b\n\n1  2");
  });

  test("collapses to one line and ellipsises past the limit", () => {
    const long = "word ".repeat(60).trim();
    const projected = projectThinkingSummary(long);
    expect(projected.truncated).toBe(true);
    expect(projected.text.endsWith("...")).toBe(true);
    expect(projected.text.length).toBeLessThanOrEqual(THINKING_SUMMARY_LIMIT);
  });

  test("a short thought is never ellipsised", () => {
    expect(projectThinkingSummary("checking the parser")).toEqual({
      text: "checking the parser",
      truncated: false,
    });
  });

  test("the pipeline is plain text then projection", () => {
    expect(thinkingSummary("**Read** the log, then `grep` it.")).toBe(
      "Read the log, then grep it.",
    );
  });

  test("a surrogate pair is never sliced in half", () => {
    const projected = projectThinkingSummary(`${"a".repeat(116)}😀😀😀`);
    expect(projected.text.endsWith("...")).toBe(true);
    expect(projected.text).not.toMatch(/[\uD800-\uDBFF]\.\.\.$/u);
  });
});

describe("settle boundary", () => {
  test("is the end of the last blank line outside a fence", () => {
    expect(thinkingSettleBoundary("one\n\ntwo\n")).toBe(5);
  });

  test("ignores blank lines inside a fenced block", () => {
    expect(thinkingSettleBoundary("one\n\n```\n\n\n```\n")).toBe(5);
  });

  test("is zero before the first blank line", () => {
    expect(thinkingSettleBoundary("still writing")).toBe(0);
  });
});

describe("streaming-stable label", () => {
  test("grows while the thought is short", () => {
    const tracker = new ThinkingSummaryTracker();
    expect(tracker.update("Reading")).toBe("Reading");
    expect(tracker.update("Reading the file")).toBe("Reading the file");
  });

  test("holds at a settled block once the label is ellipsised", () => {
    const tracker = new ThinkingSummaryTracker();
    const firstBlock = `${"alpha ".repeat(40).trim()}\n\n`;
    const held = tracker.update(firstBlock);
    expect(held.endsWith("...")).toBe(true);
    // More tokens in the *next* block do not rewrite the settled label.
    expect(tracker.update(`${firstBlock}beta`)).toBe(held);
    expect(tracker.update(`${firstBlock}beta gamma`)).toBe(held);
  });

  test("a short first block re-projects from the whole thought", () => {
    const tracker = new ThinkingSummaryTracker();
    const short = "start\n\n";
    expect(tracker.update(short)).toBe("start");
    const longer = `${short}${"delta ".repeat(40).trim()}`;
    expect(tracker.update(longer).startsWith("start delta")).toBe(true);
  });

  test("a thought that stops truncating releases the held label", () => {
    const tracker = new ThinkingSummaryTracker();
    const long = `${"alpha ".repeat(40).trim()}\n\n`;
    tracker.update(long);
    expect(tracker.update("short again")).toBe("short again");
  });
});
