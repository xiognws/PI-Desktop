/**
 * Credits belong to the gateway account, not to a model.
 *
 * A session in smart mode has no provider of its own, yet the turn it produces can be
 * answered by an in-app model and charged to that account. The chip used to resolve the
 * balance only from the session's own provider, so smart mode hid it even while the
 * gateway was up and being charged — the regression this pins down.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/desktop/src/lib/in-app-credits.ts", "utf8");
const component = readFileSync("apps/desktop/src/components/StatusBarCredits.tsx", "utf8");

test("a session provider resolves to its own surface", () => {
  // The direct lookup wins: a session bound to the gateway keeps its own balance.
  const body = source.slice(source.indexOf("export function creditsSurfaceFor"));
  assert.match(body, /const direct = inAppProviderSurfaceFor\(providers, providerId\)/);
  assert.match(body, /if \(direct\) return direct/);
});

test("a routed session falls back to the single in-app provider", () => {
  // Smart mode carries no provider id; with one gateway shipped there is no ambiguity
  // about whose balance to show.
  const body = source.slice(source.indexOf("export function creditsSurfaceFor"));
  assert.match(body, /providers\.length === 1 \? providers\[0\] : undefined/);
});

test("several providers with no match stay hidden rather than guess", () => {
  const body = source.slice(source.indexOf("export function creditsSurfaceFor"));
  const fallback = body.slice(body.indexOf("return providers.length"));
  assert.ok(
    fallback.trim().startsWith("return providers.length === 1"),
    "the fallback must be conditional on there being exactly one provider",
  );
});

test("the status bar resolves the balance through that rule", () => {
  assert.match(
    component,
    /const surface = creditsSurfaceFor\(surfaces, binding\.providerId\)/,
    "StatusBarCredits must use the account-level resolution, not the model-level one",
  );
  assert.ok(
    !component.includes("inAppProviderSurfaceFor(surfaces"),
    "the model-level lookup must not be used directly by the chip",
  );
});
