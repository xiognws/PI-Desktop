/**
 * Tests for recent-models.ts — recent list bookkeeping, dedup, smart-mode
 * passthrough and backward-compatible loading of old persisted entries.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  loadRecentModels,
  rememberModelInList,
  sameRecentModel,
  saveRecentModels,
} from "./recent-models";
import type { SmartModeSnapshot } from "@pi-workspace/shared";
import { DEFAULT_SMART_POLICY } from "@pi-workspace/shared";

// The desktop app runs in a renderer with a real localStorage; the node test
// environment has none, so back it with an in-memory map before importing the
// module under test.
const storage = new Map<string, string>();
if (typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
      clear: () => storage.clear(),
      key: (i: number) => [...storage.keys()][i] ?? null,
      get length() {
        return storage.size;
      },
    },
  });
}

type Binding = SmartModeSnapshot["main"];
const binding = (providerId: string, modelId: string): Binding => ({
  providerId,
  modelId,
});

const smart = (templateId = "tpl-1"): SmartModeSnapshot => ({
  templateId,
  templateName: "tpl",
  main: binding("anthropic", "claude"),
  sub: binding("anthropic", "haiku"),
  policy: { ...DEFAULT_SMART_POLICY },
});

describe("recent-models", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test("rememberModelInList keeps smartMode on a repeated provider+model entry", () => {
    const first = rememberModelInList([], {
      providerId: "anthropic",
      modelId: "Claude",
      smartMode: smart("old"),
    });
    const second = rememberModelInList(first, {
      providerId: "anthropic",
      modelId: "claude", // case-insensitive dedup
      smartMode: smart("new"),
    });
    expect(second).toHaveLength(1);
    expect(second[0].smartMode?.templateId).toBe("new");
  });

  test("rememberModelInList keeps smartMode when re-remembering without smartMode", () => {
    const first = rememberModelInList([], {
      providerId: "openai",
      modelId: "gpt-4o",
      smartMode: smart(),
    });
    const second = rememberModelInList(first, {
      providerId: "openai",
      modelId: "gpt-4o",
    });
    expect(second).toHaveLength(1);
    expect(second[0].smartMode?.templateId).toBe("tpl-1");
  });

  test("rememberModelInList clears smartMode when re-remembering with an explicit null", () => {
    // Switching back to a plain model must drop the abandoned smart pair;
    // `null` is an explicit clear, not "keep the old value".
    const first = rememberModelInList([], {
      providerId: "anthropic",
      modelId: "claude",
      smartMode: smart("old"),
    });
    const second = rememberModelInList(first, {
      providerId: "anthropic",
      modelId: "claude",
      smartMode: null,
    });
    expect(second).toHaveLength(1);
    expect(second[0].smartMode).toBeNull();
  });

  test("rememberModelInList keeps the old smartMode when smartMode is undefined", () => {
    const first = rememberModelInList([], {
      providerId: "anthropic",
      modelId: "claude",
      smartMode: smart("old"),
    });
    // Explicitly spelled `smartMode: undefined` must behave like omission.
    const second = rememberModelInList(first, {
      providerId: "anthropic",
      modelId: "claude",
      smartMode: undefined,
    });
    expect(second).toHaveLength(1);
    expect(second[0].smartMode?.templateId).toBe("old");
  });

  test("rememberModelInList overwrites an existing smartMode with a new snapshot", () => {
    const first = rememberModelInList([], {
      providerId: "anthropic",
      modelId: "claude",
      smartMode: smart("old"),
    });
    const second = rememberModelInList(first, {
      providerId: "anthropic",
      modelId: "claude",
      smartMode: smart("new"),
    });
    expect(second).toHaveLength(1);
    expect(second[0].smartMode?.templateId).toBe("new");
    expect(second[0].smartMode?.main.modelId).toBe("claude");
  });

  test("rememberModelInList caps the list at 20", () => {
    let list: ReturnType<typeof rememberModelInList> = [];
    for (let i = 0; i < 25; i++) {
      list = rememberModelInList(list, { providerId: "p", modelId: `m-${i}` });
    }
    expect(list).toHaveLength(20);
    expect(list[0].modelId).toBe("m-24");
  });

  test("loadRecentModels parses old entries missing smartMode without dropping them", () => {
    localStorage.setItem(
      "pi.desktop.recentModels",
      JSON.stringify([
        { providerId: "openai", modelId: "gpt-4o" },
        { providerId: "anthropic", modelId: "claude", smartMode: smart() },
      ]),
    );
    const loaded = loadRecentModels();
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toEqual({ providerId: "openai", modelId: "gpt-4o" });
    expect(loaded[0].smartMode).toBeUndefined();
    expect(loaded[1].smartMode?.templateId).toBe("tpl-1");
  });

  test("loadRecentModels ignores malformed storage", () => {
    localStorage.setItem("pi.desktop.recentModels", "not-json");
    expect(loadRecentModels()).toEqual([]);
  });

  test("sameRecentModel ignores model case", () => {
    expect(
      sameRecentModel({ providerId: "a", modelId: "x" }, { providerId: "a", modelId: "X" }),
    ).toBe(true);
    expect(sameRecentModel({ providerId: "a", modelId: "x" }, { providerId: "b", modelId: "x" })).toBe(
      false,
    );
  });

  test("saveRecentModels persists and round-trips through loadRecentModels", () => {
    const store = loadRecentModels();
    const next = rememberModelInList(store, {
      providerId: "anthropic",
      modelId: "claude",
      smartMode: smart(),
    });
    saveRecentModels(next);
    expect(loadRecentModels()).toEqual(next);
  });
});
