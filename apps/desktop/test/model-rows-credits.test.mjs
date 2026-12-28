import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { modelRows } = require("../resources/in-app-providers/workbuddy/server.cjs");

const row = (overrides) => ({
  id: "deepseek-v4.1-flash",
  name: "DeepSeek V4.1 Flash",
  contextWindow: 128000,
  maxTokens: 8192,
  supportsImages: false,
  reasoning: true,
  ...overrides,
});

test("a published multiplier crosses the bridge verbatim", () => {
  const [listed] = modelRows([row({ billing: { credits: "x0.03 credits", free: false } })], "workbuddy");
  assert.equal(listed.credits, "x0.03 credits");
  assert.equal("free" in listed, false);
  assert.equal("rate_unknown" in listed, false);
});

test("a free row says free and never claims a multiplier it did not publish", () => {
  const [listed] = modelRows([row({ billing: { credits: "x0.00 credits", free: true } })], "workbuddy");
  assert.equal(listed.free, true);
  assert.equal(listed.credits, "x0.00 credits");
});

test("an unknown rate is marked unknown instead of being given a number", () => {
  const [listed] = modelRows([row({ billing: { credits: "x0.29 credits", rateUnknown: true } })], "workbuddy");
  assert.equal(listed.rate_unknown, true);
});

test("a row the upstream never priced carries no credit fields at all", () => {
  const [listed] = modelRows([row({})], "workbuddy");
  assert.equal("credits" in listed, false);
  assert.equal("free" in listed, false);
  assert.equal("rate_unknown" in listed, false);
});
