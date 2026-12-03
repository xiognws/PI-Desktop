/**
 * Tests for session-model.ts — verify that inheritedSessionModelBinding
 * uses the most recent available model when creating a new session.
 */
import { describe, expect, test } from "vitest";
import {
  availableRecentModels,
  inheritedSessionModelBinding,
  pinnedSessionModelBinding,
  lastUsedSessionModel,
  sessionNeedsModelPin,
} from "./session-model";
import type { RecentModel } from "./recent-models";
import { DEFAULT_SMART_POLICY, type SmartModeSnapshot } from "@pi-workspace/shared";

const smart = (templateId = "tpl-1"): SmartModeSnapshot => ({
  templateId,
  templateName: "tpl",
  main: { providerId: "anthropic", modelId: "claude" },
  sub: { providerId: "anthropic", modelId: "haiku" },
  policy: { ...DEFAULT_SMART_POLICY },
});

const providers = [
  {
    id: "openai",
    defaultModelId: "gpt-4o-mini",
    models: [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }],
    enabled: true,
    hasSecret: true,
  },
  {
    id: "anthropic",
    defaultModelId: "claude-3-5-sonnet",
    models: [{ id: "claude-3-5-sonnet" }, { id: "claude-3-5-haiku" }],
    enabled: true,
    hasSecret: true,
  },
];

describe("availableRecentModels", () => {
  test("filters to models present in the provider's model list", () => {
    const recents: RecentModel[] = [
      { providerId: "openai", modelId: "gpt-4o" },
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "nonexistent", modelId: "model-x" },
    ];
    const result = availableRecentModels(recents, providers);
    expect(result).toEqual([
      { providerId: "openai", modelId: "gpt-4o" },
      { providerId: "openai", modelId: "gpt-4o-mini" },
    ]);
  });

  test("excludes models with disabled or unauthenticated providers", () => {
    const disabledProviders = [
      { ...providers[0], enabled: false },
      { ...providers[1], hasSecret: false, authKind: "api-key" },
    ];
    const recents: RecentModel[] = [
      { providerId: "openai", modelId: "gpt-4o" },
      { providerId: "anthropic", modelId: "claude-3-5-sonnet" },
    ];
    expect(availableRecentModels(recents, disabledProviders)).toEqual([]);
  });

  test("excludes image-generation models from inheritance", () => {
    const settings = {
      imageGeneration: { providerId: "openai", modelId: "gpt-4o-mini" },
      imageGenerationModels: [],
    };
    const recents: RecentModel[] = [
      { providerId: "openai", modelId: "gpt-4o-mini" }, // is image gen
      { providerId: "openai", modelId: "gpt-4o" },      // not image gen
    ];
    const result = availableRecentModels(recents, providers, settings);
    expect(result).toEqual([{ providerId: "openai", modelId: "gpt-4o" }]);
  });
});

describe("inheritedSessionModelBinding", () => {
  test("returns draft as-is when both providerId and modelId are present", () => {
    const result = inheritedSessionModelBinding({
      draft: { providerId: "anthropic", modelId: "claude-3-5-haiku" },
      settings: null,
      providers,
      recentModels: [{ providerId: "openai", modelId: "gpt-4o" }],
    });
    expect(result).toEqual({ providerId: "anthropic", modelId: "claude-3-5-haiku" });
  });

  test("inheriting from recentModels: most recent available wins", () => {
    const recents: RecentModel[] = [
      { providerId: "openai", modelId: "gpt-4o" },          // most recent
      { providerId: "anthropic", modelId: "claude-3-5-sonnet" },
    ];
    const result = inheritedSessionModelBinding({
      draft: null,
      settings: null,
      providers,
      recentModels: recents,
    });
    expect(result).toEqual({ providerId: "openai", modelId: "gpt-4o" });
  });

  test("skips unavailable recent models and falls through to the next", () => {
    const recents: RecentModel[] = [
      { providerId: "gone", modelId: "model-z" },           // not in providers
      { providerId: "anthropic", modelId: "claude-3-5-haiku" },
    ];
    const result = inheritedSessionModelBinding({
      draft: null,
      settings: null,
      providers,
      recentModels: recents,
    });
    expect(result).toEqual({ providerId: "anthropic", modelId: "claude-3-5-haiku" });
  });

  test("falls back to legacy defaultProviderId/defaultModelId when no recent available", () => {
    const recents: RecentModel[] = [
      { providerId: "nonexistent", modelId: "m" },
    ];
    const settings = {
      defaultProviderId: "anthropic",
      defaultModelId: "claude-3-5-sonnet",
    };
    const result = inheritedSessionModelBinding({
      draft: null,
      settings,
      providers,
      recentModels: recents,
    });
    expect(result).toEqual({ providerId: "anthropic", modelId: "claude-3-5-sonnet" });
  });

  test("falls back to first provider's default model when nothing else applies", () => {
    const result = inheritedSessionModelBinding({
      draft: null,
      settings: null,
      providers,
      recentModels: [],
    });
    expect(result).toEqual({ providerId: "openai", modelId: "gpt-4o" });
  });

  test("empty providers returns empty binding", () => {
    const result = inheritedSessionModelBinding({
      draft: null,
      settings: null,
      providers: [],
      recentModels: [],
    });
    expect(result).toEqual({});
  });

  test("carries the most recent entry's smartMode into the inherited binding", () => {
    const recents: RecentModel[] = [
      { providerId: "anthropic", modelId: "claude-3-5-sonnet", smartMode: smart() },
      { providerId: "openai", modelId: "gpt-4o", smartMode: null },
    ];
    const result = inheritedSessionModelBinding({
      draft: null,
      settings: null,
      providers,
      recentModels: recents,
    });
    expect(result).toEqual({
      providerId: "anthropic",
      modelId: "claude-3-5-sonnet",
      smartMode: expect.objectContaining({ templateId: "tpl-1" }),
    });
  });

  test("draft's explicit model does not inherit the recent entry's smartMode", () => {
    const recents: RecentModel[] = [
      { providerId: "anthropic", modelId: "claude-3-5-sonnet", smartMode: smart() },
    ];
    const result = inheritedSessionModelBinding({
      draft: { providerId: "openai", modelId: "gpt-4o" },
      settings: null,
      providers,
      recentModels: recents,
    });
    // The draft takes precedence and no smartMode is carried over.
    expect(result).toEqual({ providerId: "openai", modelId: "gpt-4o" });
    expect(result.smartMode).toBeUndefined();
  });

  test("draft's own smartMode survives the early-return path", () => {
    // A new chat's draft carries the main model + smart pair from the last
    // pick. The draft early-return must keep smartMode, otherwise the new
    // session drops back to a plain single-model binding.
    const draftSmart = smart("tpl-draft");
    const result = inheritedSessionModelBinding({
      draft: { providerId: "anthropic", modelId: "claude-3-5-sonnet", smartMode: draftSmart },
      settings: null,
      providers,
      recentModels: [{ providerId: "openai", modelId: "gpt-4o", smartMode: smart("tpl-recent") }],
    });
    expect(result).toEqual({
      providerId: "anthropic",
      modelId: "claude-3-5-sonnet",
      smartMode: draftSmart,
    });
  });

  test("old-format recents (no smartMode field) load and inherit without a smartMode", () => {
    const legacyEntry: Record<string, unknown> = {
      providerId: "openai",
      modelId: "gpt-4o",
    };
    const result = inheritedSessionModelBinding({
      draft: null,
      settings: null,
      providers,
      recentModels: [legacyEntry as unknown as RecentModel],
    });
    // No crash on a missing smartMode field; the entry simply has none.
    expect(result).toEqual({ providerId: "openai", modelId: "gpt-4o" });
    expect(result.smartMode).toBeUndefined();
  });
});

describe("lastUsedSessionModel", () => {
  test("returns the newest turn with a model", () => {
    const messages = [
      { providerId: "openai", modelId: "gpt-4o" },
      { providerId: "anthropic", modelId: "claude-3-5-sonnet" },
    ];
    expect(lastUsedSessionModel(messages)).toEqual({
      providerId: "anthropic",
      modelId: "claude-3-5-sonnet",
    });
  });

  test("returns empty object when no message has a model", () => {
    expect(lastUsedSessionModel([])).toEqual({});
    expect(lastUsedSessionModel([{ providerId: undefined, modelId: undefined }])).toEqual({});
  });
});

describe("sessionNeedsModelPin", () => {
  test("pi-native and remote sessions never need a pin", () => {
    expect(sessionNeedsModelPin({ providerId: "a", modelId: "b", source: "pi-native" })).toBe(false);
    expect(sessionNeedsModelPin({ providerId: "a", modelId: "b", source: "remote" })).toBe(false);
  });

  test("other sessions need a pin when provider or model is missing", () => {
    expect(sessionNeedsModelPin({ providerId: undefined, modelId: "b" })).toBe(true);
    expect(sessionNeedsModelPin({ providerId: "a", modelId: undefined })).toBe(true);
    expect(sessionNeedsModelPin({ providerId: "a", modelId: "b" })).toBe(false);
  });
});

describe("pinnedSessionModelBinding", () => {
  test("uses the last-used model from messages when session has no binding", () => {
    const result = pinnedSessionModelBinding({
      session: { providerId: undefined, modelId: undefined },
      messages: [{ providerId: "anthropic", modelId: "claude-3-5-haiku" }],
      settings: null,
      providers,
      recentModels: [],
    });
    expect(result).toEqual({ providerId: "anthropic", modelId: "claude-3-5-haiku" });
  });

  test("session binding takes precedence over message history", () => {
    const result = pinnedSessionModelBinding({
      session: { providerId: "openai", modelId: "gpt-4o-mini" },
      messages: [{ providerId: "anthropic", modelId: "claude-3-5-haiku" }],
      settings: null,
      providers,
      recentModels: [],
    });
    expect(result).toEqual({ providerId: "openai", modelId: "gpt-4o-mini" });
  });
});
