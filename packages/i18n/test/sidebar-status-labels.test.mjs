import assert from "node:assert/strict";
import { test } from "vitest";
import { catalogs } from "../src/index.js";

/**
 * The sidebar's status labels are looked up through a map, not written as literal
 * `t("…")` calls, so the static "every key the renderer asks for" scan cannot see
 * them. A missing entry would not fail any gate: it would silently render the
 * English fallback inside every other locale. This test is that gate.
 */
const SIDEBAR_STATUS_KEYS = [
  "sessionPermission",
  "sessionNeedsInput",
  "sessionPlanApproval",
  "sessionRunning",
  "sessionQueued",
  "sessionSelected",
  "sessionInterrupted",
  "sessionFailed",
  "sessionCompleted",
];

function navEntry(catalog, key) {
  const nav = catalog?.nav;
  return nav && typeof nav === "object" ? nav[key] : undefined;
}

test("every locale names every sidebar status state", () => {
  for (const [locale, catalog] of Object.entries(catalogs)) {
    for (const key of SIDEBAR_STATUS_KEYS) {
      const value = navEntry(catalog, key);
      assert.equal(
        typeof value,
        "string",
        `${locale} is missing nav.${key}: the row would fall back to English`,
      );
      assert.ok(value.trim().length > 0, `${locale} has an empty nav.${key}`);
    }
  }
});
