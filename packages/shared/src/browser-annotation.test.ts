/**
 * What a draft looks like after pointing at elements (ADR 0423).
 *
 * The two refusals matter more than the append: the same element twice is one
 * fact, and a draft full of context crowds out the instruction it was meant to
 * clarify.
 */
import { describe, expect, it } from "vitest";
import {
  appendAnnotationBlock,
  countAnnotationBlocks,
  MAX_ANNOTATIONS_PER_MESSAGE,
  type Annotation,
} from "./browser-annotation.js";

const annotation = (selector: string, url = "http://localhost:5173/app"): Annotation => ({
  selector,
  tag: "button",
  label: selector,
  text: "Save",
  box: { x: 1, y: 2, width: 30, height: 40 },
  style: { color: "rgb(0, 0, 0)" },
  url,
});

describe("appendAnnotationBlock", () => {
  it("appends a second element under the first, keeping the user's words on top", () => {
    const first = appendAnnotationBlock("make these consistent", annotation("button.primary"));
    expect(first).toBeTruthy();
    const second = appendAnnotationBlock(first as string, annotation("button.secondary"));
    expect(countAnnotationBlocks(second as string)).toBe(2);
    expect((second as string).startsWith("make these consistent")).toBe(true);
    expect(second as string).toContain("selector: button.primary");
    expect(second as string).toContain("selector: button.secondary");
  });

  it("treats the same element in the same page as one fact", () => {
    const first = appendAnnotationBlock("", annotation("button.primary")) as string;
    expect(appendAnnotationBlock(first, annotation("button.primary"))).toBeNull();
    // The same selector on a different page is a different element.
    const elsewhere = appendAnnotationBlock(first, annotation("button.primary", "http://localhost:5173/other"));
    expect(countAnnotationBlocks(elsewhere as string)).toBe(2);
  });

  it("stops at the cap", () => {
    let draft = "";
    for (let index = 0; index < MAX_ANNOTATIONS_PER_MESSAGE; index += 1) {
      draft = appendAnnotationBlock(draft, annotation(`button.row-${index}`)) as string;
    }
    expect(countAnnotationBlocks(draft)).toBe(MAX_ANNOTATIONS_PER_MESSAGE);
    expect(appendAnnotationBlock(draft, annotation("button.one-more"))).toBeNull();
  });

  it("keeps the block readable next to existing text", () => {
    const draft = appendAnnotationBlock("spacing is off here   ", annotation("div.card")) as string;
    expect(draft.startsWith("spacing is off here\n\n<selected-element")).toBe(true);
  });
});
