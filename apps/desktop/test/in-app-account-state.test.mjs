/**
 * "Is this machine signed in?" is a fact only the gateway can answer.
 *
 * It is also the one fact a customer could not check anywhere: the chip hid, the
 * turn failed with `not_signed_in`, and the settings card showed a port and a
 * model count. This pins the relay — a gateway answer becomes a state, and a
 * gateway that cannot be asked stays `unknown` rather than being reported as
 * signed out.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const { readAccount } = await import("../electron/main/providers/account.ts");

const ORIGIN = "http://127.0.0.1:18765";
const PATH = "/workbuddy/v1/status";

function answer(body, { status = 200, json = true } = {}) {
  return async () =>
    new Response(json ? JSON.stringify(body) : "not json", {
      status,
      headers: { "Content-Type": "application/json" },
    });
}

test("a signed-in gateway says so", async () => {
  const account = await readAccount({
    origin: ORIGIN,
    path: PATH,
    apiKey: "k",
    fetchImpl: answer({ state: "signed-in", expiresAtMs: 1, source: "desktop" }),
  });
  assert.equal(account.state, "signed-in");
  assert.ok(account.checkedAt > 0);
});

test("a signed-out gateway carries its reason", async () => {
  const account = await readAccount({
    origin: ORIGIN,
    path: PATH,
    apiKey: "k",
    fetchImpl: answer({
      state: "signed-out",
      reasonCode: "no-credential",
      reason: "workbuddy: no signed-in WorkBuddy account found",
    }),
  });
  assert.equal(account.state, "signed-out");
  assert.equal(account.reasonCode, "no-credential");
  assert.match(String(account.reason), /no signed-in WorkBuddy account/u);
});

test("an unreadable gateway is unknown, never signed out", async () => {
  for (const fetchImpl of [
    answer({ ok: false }, { status: 401 }),
    answer({}, { status: 500 }),
    answer("nonsense", { json: false }),
    async () => {
      throw new Error("ECONNREFUSED");
    },
  ]) {
    const account = await readAccount({ origin: ORIGIN, path: PATH, apiKey: "k", fetchImpl });
    assert.equal(account.state, "unknown");
    assert.ok(account.reasonCode !== undefined);
  }
});

test("the settings card renders the signed-out reason", () => {
  const card = readFileSync("src/components/settings/InAppProviderCard.tsx", "utf8");
  const advice = readFileSync("src/lib/in-app-provider-advice.ts", "utf8");
  // The decision lives in one place both surfaces can share, so the card asks it and
  // renders the answer instead of re-deriving "signed out" of its own.
  assert.match(card, /inAppProviderAdvice\(/);
  assert.match(card, /t\("settings\.inAppProviderSignedOut", \{[^}]*reason:/);
  assert.match(advice, /input\.account\?\.state === "signed-out"/);
  assert.ok(
    !card.includes('account?.state === "unknown"'),
    "an unreadable gateway must not be rendered as a fault",
  );
  assert.ok(
    !/state === "unknown"/u.test(advice),
    "an unreadable gateway must not be a branch of the advice either",
  );
});
