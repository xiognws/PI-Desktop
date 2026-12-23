/**
 * Which of the three empty states an in-app gateway is in, and whether it is the
 * user's to fix. The precedence is the part worth pinning: a missing desktop client
 * makes `signed-out` a symptom, not a second thing to do.
 */
import assert from "node:assert/strict";

import test from "node:test";

const { inAppProviderAdvice } = await import("../src/lib/in-app-provider-advice.ts");

test("a missing desktop client outranks a signed-out account", () => {
  const advice = inAppProviderAdvice({
    running: true,
    models: 0,
    account: { state: "signed-out", reasonCode: "no-credential" },
    credential: { desktopApp: "missing", searched: "complete" },
  });
  // One install fixes both, so telling the user about the sign-in as well would send
  // them to a button that cannot work.
  assert.deepEqual(advice, { kind: "desktop-app-missing", searched: "complete" });
});

test("a missing desktop client is reported even while the gateway serves", () => {
  const advice = inAppProviderAdvice({
    running: true,
    models: 0,
    credential: { desktopApp: "missing" },
  });
  assert.deepEqual(advice, { kind: "desktop-app-missing" });
});

test("a signed-out account keeps its reason and code", () => {
  const advice = inAppProviderAdvice({
    running: true,
    models: 0,
    account: { state: "signed-out", reason: "the saved login expired", reasonCode: "no-credential" },
    credential: { desktopApp: "found", path: "C:\\WorkBuddy\\WorkBuddy.exe" },
  });
  assert.deepEqual(advice, {
    kind: "signed-out",
    reason: "the saved login expired",
    reasonCode: "no-credential",
  });
});

test("an empty list on a running gateway is its own state", () => {
  assert.deepEqual(inAppProviderAdvice({ running: true, models: 0 }), { kind: "no-models" });
});

test("an unknown account is not a claim that anything is wrong", () => {
  const advice = inAppProviderAdvice({
    running: true,
    models: 2,
    account: { state: "unknown" },
    credential: { desktopApp: "found" },
  });
  assert.equal(advice, undefined);
});

test("a stopped gateway with a known install says nothing extra", () => {
  // Switched off is already said by the row itself; an advice line here would read
  // as a second failure.
  const advice = inAppProviderAdvice({ running: false, models: 0, credential: { desktopApp: "found" } });
  assert.equal(advice, undefined);
});
