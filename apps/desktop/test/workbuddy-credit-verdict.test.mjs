/**
 * An exhausted account must not be reported as a retryable burst limit.
 *
 * The upstream answers "no credit left" with HTTP 429 far more often than 402,
 * so the bridge classified it as `soft_rate`, the runtime retried five times,
 * and the user was shown a rate-limit error for a condition no retry fixes. The
 * balance now gets the last word, and the vendor's own display message travels
 * into the error detail instead of being discarded.
 *
 * Driven through the real bridge HTTP surface with a fake upstream client: no
 * network, no credential, no WorkBuddy desktop app.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { startBridge } = require("../resources/in-app-providers/workbuddy/server.cjs");
const core = require("../resources/in-app-providers/workbuddy/core.cjs");

const KEY = "k".repeat(40);
const VARIANT = {
  id: "workbuddy",
  region: "cn",
  displayName: "WorkBuddy",
  appName: "WorkBuddy",
  env: "WORKBUDDY_AUTH_FILE",
  ownFilename: ".workbuddy-auth.json",
  catalogFilename: ".workbuddy-catalog.json",
};
const CREDENTIAL = { accessToken: "access", refreshToken: "", expiresAtMs: 0, domain: "codebuddy.cn", uid: "u1" };

/** A runtime whose upstream answers are supplied per test. */
function fakeRuntime({ chat, credits, models = [] }) {
  const calls = { chat: 0, credits: 0 };
  return {
    variant: VARIANT,
    calls,
    models: async () => models,
    source: () => "builtin",
    catalogStatus: () => ({}),
    store: {
      resolve: async () => CREDENTIAL,
      status: async () => ({ state: "signed-in" }),
    },
    client: {
      chatStream: async () => {
        calls.chat += 1;
        return chat();
      },
      fetchCredits: async () => {
        calls.credits += 1;
        return credits();
      },
    },
  };
}

const EXHAUSTED_BODY = {
  displayMsg: { zh: "额度已用完，请购买套餐" },
};

async function withBridge(runtime, body) {
  const bridge = await startBridge({ key: KEY, port: 0, runtimes: [runtime] });
  try {
    const response = await fetch(`http://127.0.0.1:${bridge.port}/workbuddy/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] }),
    });
    return { status: response.status, payload: await response.json(), bridge };
  } finally {
    await bridge.close();
  }
}

test("a 429 on an account with nothing left is reported as a credit failure", async () => {
  const runtime = fakeRuntime({
    chat: () => ({ ok: false, status: 429, kind: "soft_rate", message: JSON.stringify(EXHAUSTED_BODY) }),
    credits: () => ({ total: 0, accounts: [] }),
  });
  const { status, payload } = await withBridge(runtime);
  assert.equal(status, 402, "an exhausted balance is not retryable");
  assert.equal(payload.error.code, "hard_credit");
  assert.match(payload.error.message, /no credit left/);
  assert.match(payload.error.message, /额度已用完/, "the vendor's own wording reaches the user");
  assert.equal(runtime.calls.chat, 1);
  assert.equal(runtime.calls.credits, 1);
});

test("a 429 on an account that still has credit stays a retryable rate limit", async () => {
  const runtime = fakeRuntime({
    chat: () => ({
      ok: false,
      status: 429,
      kind: "soft_rate",
      message: JSON.stringify({ error: { message: "Rate limit exceeded, retry in 30s" } }),
    }),
    credits: () => ({ total: 1280, accounts: [{ packageName: "pro", remain: 1280, size: 5000 }] }),
  });
  const { status, payload } = await withBridge(runtime);
  assert.equal(status, 429);
  assert.equal(payload.error.code, "soft_rate");
  assert.match(payload.error.message, /retry in 30s/, "the vendor's retry hint survives");
});

test("an unreadable balance proves nothing and keeps the upstream kind", async () => {
  const runtime = fakeRuntime({
    chat: () => ({ ok: false, status: 429, kind: "soft_rate", message: "" }),
    credits: () => {
      throw new Error("workbuddy upstream unavailable (http 502)");
    },
  });
  const { status, payload } = await withBridge(runtime);
  assert.equal(status, 429);
  assert.equal(payload.error.code, "soft_rate");
});

test("an unmetered plan is never 'out of credit', even at a zero balance", async () => {
  const runtime = fakeRuntime({
    chat: () => ({ ok: false, status: 429, kind: "soft_rate", message: "" }),
    credits: () => ({ total: 0, accounts: [] }),
    models: [{ id: "hy3", billing: { free: true } }],
  });
  const { status, payload } = await withBridge(runtime);
  assert.equal(status, 429);
  assert.equal(payload.error.code, "soft_rate");
});

test("the retries of one turn share a single balance read", async () => {
  const runtime = fakeRuntime({
    chat: () => ({ ok: false, status: 429, kind: "soft_rate", message: "" }),
    credits: () => ({ total: 0, accounts: [] }),
  });
  const bridge = await startBridge({ key: KEY, port: 0, runtimes: [runtime] });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetch(`http://127.0.0.1:${bridge.port}/workbuddy/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Connection: "close" },
        body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(response.status, 402);
      await response.json();
    }
  } finally {
    await bridge.close();
  }
  assert.equal(runtime.calls.credits, 1, "five retries must not become five billing reads");
});

test("the marker table reads exhaustion in the words this vendor actually uses", () => {
  const hardCredit = [
    '{"error":{"message":"额度已用完，请购买套餐"}}',
    '{"displayMsg":{"zh":"积分已用完，请充值"}}',
    '{"error":{"message":"credit limit reached"}}',
    '{"error":{"message":"insufficient_quota"}}',
    '{"error":{"message":"quota has been exhausted"}}',
  ];
  for (const body of hardCredit) {
    assert.equal(core.classifyUpstreamError(429, body), "hard_credit", body);
  }
  // A genuine burst limit keeps its own wording and stays retryable.
  for (const body of ['{"error":{"message":"Rate limit exceeded"}}', '{"msg":"请求过于频繁，请稍后再试"}']) {
    assert.equal(core.classifyUpstreamError(429, body), "soft_rate", body);
  }
});
