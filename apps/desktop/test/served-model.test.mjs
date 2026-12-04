/**
 * Which half answered, and making that visible without a reload.
 *
 * Two claims worth locking: the tier is decided by binding (so a session that
 * changed its pair, or a delegate's own model, never claims a half), and the
 * merge that puts a served model onto an already-rendered turn touches the
 * binding and nothing else.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { mergeServedModel, servedTierOf } from "../src/lib/served-model.ts";

const PAIR = {
  templateId: "default",
  templateName: "Smart",
  main: { providerId: "p", modelId: "deepseek-v4.1-flash" },
  sub: { providerId: "p", modelId: "hy4flash-free" },
  policy: {
    turnRouting: true,
    delegateToSub: true,
    stickyMainTurns: 1,
    escalateAfterToolErrors: 2,
    escalateAfterBudgetUsed: 0.6,
    simplePromptChars: 600,
    mainPromptChars: 1800,
  },
};

test("the pair's worker model reads as the sub half", () => {
  assert.equal(servedTierOf(PAIR, "hy4flash-free"), "sub");
});

test("the pair's strong model reads as the main half", () => {
  assert.equal(servedTierOf(PAIR, "deepseek-v4.1-flash"), "main");
});

test("a model the pair does not name has no tier", () => {
  assert.equal(servedTierOf(PAIR, "glm-5.3-flash"), undefined);
  assert.equal(servedTierOf(PAIR, ""), undefined);
  assert.equal(servedTierOf(null, "hy4flash-free"), undefined);
});

test("an opted-out session has no pair, so nothing claims a half", () => {
  assert.equal(servedTierOf({ enabled: false }, "hy4flash-free"), undefined);
});

test("a reply picks up the served model and keeps everything else", () => {
  const messages = [
    { id: "u1", role: "user", content: "go", createdAt: "2026-12-04T00:00:00Z" },
    { id: "a1", role: "assistant", content: "done", createdAt: "2026-12-04T00:00:01Z" },
  ];
  const served = new Map([["a1", { modelId: "hy4flash-free", providerId: "p" }]]);
  const merged = mergeServedModel(messages, served);
  assert.deepEqual(merged[1], {
    id: "a1",
    role: "assistant",
    content: "done",
    createdAt: "2026-12-04T00:00:01Z",
    modelId: "hy4flash-free",
    providerId: "p",
  });
  assert.deepEqual(merged[0], messages[0], "a prompt is not stamped");
});

test("a message that already names a model keeps its own", () => {
  const messages = [
    { id: "a1", role: "assistant", content: "x", createdAt: "t", modelId: "glm-5.3-flash" },
  ];
  const merged = mergeServedModel(messages, new Map([["a1", { modelId: "hy4flash-free" }]]));
  assert.equal(merged[0].modelId, "glm-5.3-flash");
});

test("nothing to add returns the original array, so the store can skip a render", () => {
  const messages = [
    { id: "u1", role: "user", content: "go", createdAt: "t" },
    { id: "a1", role: "assistant", content: "x", createdAt: "t", modelId: "hy4flash-free" },
  ];
  const merged = mergeServedModel(messages, new Map([["a1", { modelId: "hy4flash-free" }]]));
  assert.equal(merged, messages);
});

test("a served row the screen never had is ignored", () => {
  const messages = [{ id: "a1", role: "assistant", content: "x", createdAt: "t" }];
  const merged = mergeServedModel(messages, new Map([["other", { modelId: "hy4flash-free" }]]));
  assert.equal(merged, messages);
});
