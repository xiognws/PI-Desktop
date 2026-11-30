import { describe, expect, it } from "vitest";
import {
  OUTPUT_STYLE_IDS,
  outputStyleInstruction,
  resolveOutputStyle,
  withOutputStyle,
} from "./output-styles.js";

describe("output styles", () => {
  it("maps anything unknown to the default style", () => {
    expect(resolveOutputStyle("concise")).toBe("concise");
    expect(resolveOutputStyle("explanatory")).toBe("explanatory");
    expect(resolveOutputStyle("default")).toBe("default");
    expect(resolveOutputStyle("shouty")).toBe("default");
    expect(resolveOutputStyle(undefined)).toBe("default");
    expect(resolveOutputStyle(7)).toBe("default");
  });

  it("gives the default style nothing to say", () => {
    expect(outputStyleInstruction("default")).toBeNull();
  });

  it("keeps every style's instruction about writing, never about permission", () => {
    for (const id of OUTPUT_STYLE_IDS) {
      const text = outputStyleInstruction(id);
      if (!text) continue;
      expect(text).toContain("how you write, not what you are allowed to do");
      // A style that could grant capability would be a security surface, not a
      // presentation choice.
      expect(text.toLowerCase()).not.toContain("always allow");
      expect(text.toLowerCase()).not.toContain("skip approval");
    }
  });

  it("appends after the user's own text so a written instruction outranks a picker", () => {
    const custom = withOutputStyle({ append: "House rules." }, "concise");
    expect(custom?.append?.startsWith("House rules.")).toBe(true);
    expect(custom?.append).toContain("Output style: concise");
  });

  it("creates the append slot when the user has no file at all", () => {
    const custom = withOutputStyle(undefined, "explanatory");
    expect(custom?.append).toContain("Output style: explanatory");
  });

  it("leaves the resolved prompt alone for the default style", () => {
    const original = { replace: "persona", append: "House rules." };
    expect(withOutputStyle(original, "default")).toEqual(original);
  });
});
