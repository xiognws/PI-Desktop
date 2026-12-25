import { describe, expect, it } from "vitest";
import { dedupeComposerTransformsById } from "./composer-transform-dedup";

type Transform = { id: string; title: string; pluginId: string };

const transform = (id: string, pluginId: string, title = "增强提示词"): Transform => ({
  id,
  title,
  pluginId,
});

describe("dedupeComposerTransformsById", () => {
  it("keeps only the first entry when two plugins contribute the same transform id", () => {
    const first = transform("enhance", "plugin-a");
    const second = transform("enhance", "plugin-b");

    const result = dedupeComposerTransformsById([first, second]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(first);
    expect(result[0]?.pluginId).toBe("plugin-a");
  });

  it("keeps every entry when transform ids differ", () => {
    const enhance = transform("enhance", "plugin-a");
    const compress = transform("compress", "plugin-b");

    const result = dedupeComposerTransformsById([enhance, compress]);

    expect(result).toEqual([enhance, compress]);
  });

  it("preserves input order (first plugin wins, plugin iteration order)", () => {
    const a = transform("a", "plugin-a");
    const b = transform("b", "plugin-b");
    const duplicateA = transform("a", "plugin-c");
    const c = transform("c", "plugin-d");

    const result = dedupeComposerTransformsById([a, b, duplicateA, c]);

    expect(result).toEqual([a, b, c]);
    expect(result.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("collapses one multi-transform plugin against another plugin's duplicate id", () => {
    // plugin-a contributes [a, b, c]; plugin-b contributes [a] again.
    const a = transform("a", "plugin-a");
    const b = transform("b", "plugin-a");
    const c = transform("c", "plugin-a");
    const duplicateA = transform("a", "plugin-b");

    const result = dedupeComposerTransformsById([a, b, c, duplicateA]);

    expect(result.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(result).toEqual([a, b, c]);
    expect(result.every((item) => item.pluginId === "plugin-a")).toBe(true);
  });

  it("never keys on the transform title", () => {
    // Same ids, but the duplicate carries a different title: id still wins.
    const a = transform("a", "plugin-a", "增强提示词");
    const b = transform("b", "plugin-a", "增强提示词");
    const c = transform("c", "plugin-a", "增强提示词");
    const duplicateALenamed = transform("a", "plugin-b", "强化提示词");

    const result = dedupeComposerTransformsById([a, b, c, duplicateALenamed]);

    expect(result.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(result[0]?.title).toBe("增强提示词");
    expect(result[0]?.pluginId).toBe("plugin-a");
  });
});
