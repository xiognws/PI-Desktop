/**
 * The composer credit chip is a statement about the model in use, so it may
 * only exist while the selected model is served by the running in-app gateway.
 * Another provider, a stopped gateway, a free account, a failed read and an
 * empty balance all render nothing.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import test from "node:test";

const { creditsChipView, formatCreditsAmount } = await import(
  "../src/lib/in-app-credits-visibility.ts"
);

const surface = {
  providerId: "workbuddy-provider-row",
  running: true,
  creditsPath: "/v1/credits",
};

const okResult = {
  ok: true,
  credits: {
    free: false,
    total: 42.5,
    accounts: [{ name: "P1", remain: 20, size: 100 }],
    fetchedAt: 1,
  },
};

test("shows the balance for the selected gateway provider", () => {
  const view = creditsChipView({
    providerId: "workbuddy-provider-row",
    surface,
    result: okResult,
  });
  assert.deepEqual(view, {
    total: 42.5,
    accounts: [{ name: "P1", remain: 20, size: 100 }],
  });
});

test("hides the balance for any other provider or an unselected model", () => {
  for (const providerId of ["other-provider", undefined, ""]) {
    assert.equal(
      creditsChipView({ providerId, surface, result: okResult }),
      null,
      `providerId=${String(providerId)}`,
    );
  }
  assert.equal(creditsChipView({ providerId: "workbuddy-provider-row", result: okResult }), null);
});

test("hides the balance while the gateway is not running or has no credit route", () => {
  assert.equal(
    creditsChipView({
      providerId: "workbuddy-provider-row",
      surface: { ...surface, running: false },
      result: okResult,
    }),
    null,
  );
  assert.equal(
    creditsChipView({
      providerId: "workbuddy-provider-row",
      surface: { ...surface, creditsPath: undefined },
      result: okResult,
    }),
    null,
  );
});

test("hides the balance before a reading, after a failure, on a free plan, and at zero", () => {
  for (const result of [
    null,
    undefined,
    { ok: false, reason: "signed_out" },
    { ok: false, reason: "not_running" },
    { ok: true, credits: { ...okResult.credits, free: true } },
    { ok: true, credits: { ...okResult.credits, total: 0 } },
    { ok: true, credits: { ...okResult.credits, total: Number.NaN } },
  ]) {
    assert.equal(
      creditsChipView({ providerId: "workbuddy-provider-row", surface, result }),
      null,
      JSON.stringify(result),
    );
  }
});

test("credit amounts stay readable without trailing zeros", () => {
  assert.equal(formatCreditsAmount(120), "120");
  assert.equal(formatCreditsAmount(42.5), "42.5");
  assert.equal(formatCreditsAmount(42.567), "42.57");
});

test("the toolbar renders the chip from the selected model's provider", () => {
  const toolbar = readFileSync(
    new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
    "utf8",
  );
  assert.match(toolbar, /import \{ InAppCreditsChip \} from "\.\/InAppCreditsChip";/);
  assert.match(toolbar, /<InAppCreditsChip providerId=\{providerId\} runActive=\{runActive\} \/>/);
  // The chip sits beside the model picker in the right toolbar group.
  assert.ok(
    toolbar.indexOf("<InAppCreditsChip") < toolbar.indexOf("<ComposerModelPicker"),
    "credits chip precedes the model picker",
  );
});

test("the chip matches the provider strictly instead of any gateway fallback", () => {
  const chip = readFileSync(
    new URL("../src/features/chat/composer/InAppCreditsChip.tsx", import.meta.url),
    "utf8",
  );
  assert.match(chip, /inAppProviderSurfaceFor\(surfaces, providerId\)/);
  assert.doesNotMatch(chip, /creditsSurfaceFor/);
  assert.match(chip, /creditsChipView\(\{ providerId, surface, result \}\)/);
});

test("both shipped locales carry the credit chip copy", () => {
  for (const locale of ["en", "zh-CN"]) {
    const source = readFileSync(
      new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url),
      "utf8",
    );
    for (const key of ["creditsRemaining", "creditsAccount", "creditsAccountRemain"]) {
      assert.match(source, new RegExp(`${key}:`), `${locale} ${key}`);
    }
  }
});
