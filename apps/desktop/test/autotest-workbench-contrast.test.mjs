/**
 * Contrast of the workbench tokens, measured from style.css (WCAG 2.2 AA).
 *
 * The review's §4.2 numbers came from a throwaway script in the scratch dir that
 * was pruned, so the acceptance checklist pointed at a file nobody had. The rule
 * now lives in `scripts/autotest-ui-contrast.mjs` and this test runs it on every
 * `node --test`, which is what makes token edits (bg tweaks, a new soft colour)
 * fail fast instead of silently shipping a 4.4:1 pair.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const contrast = await import(pathToFileURL(join(repo, "scripts", "autotest-ui-contrast.mjs")).href);

test("both themes are parsed out of style.css", () => {
  const tokens = contrast.readTokens();
  assert.match(tokens.light["--fg"], /^#[0-9a-f]{6}$/);
  assert.match(tokens.dark["--fg"], /^#[0-9a-f]{6}$/);
  assert.notEqual(tokens.light["--fg"], tokens.dark["--fg"], "dark theme must not reuse the light tokens");
  assert.ok(tokens.light["--surface"], "surface token missing");
  assert.ok(tokens.light["--accent-solid"], "primary button token missing");
});

test("the ratio maths matches the WCAG reference points", () => {
  assert.equal(Math.round(contrast.ratio("#000000", "#ffffff") * 100) / 100, 21);
  assert.equal(Math.round(contrast.ratio("#ffffff", "#ffffff") * 100) / 100, 1);
  // Order of the two colours must not matter.
  assert.equal(contrast.ratio("#123456", "#abcdef"), contrast.ratio("#abcdef", "#123456"));
});

test("every text and control pair clears WCAG AA in both themes", () => {
  const result = contrast.check();
  assert.deepEqual(
    result.failures.map((row) => `${row.theme} ${row.note} ${row.ratio} < ${row.min}`),
    [],
  );
  assert.ok(result.rows.length >= 50, `only ${result.rows.length} pairs checked`);
});

test("no pair sneaks below the 4.5 / 3 thresholds", () => {
  // A threshold is either 4.5 (text) or 3 (non-text control contrast); anything
  // lower would be a quiet way to make a failing pair pass.
  for (const pair of contrast.PAIRS) {
    assert.ok([4.5, 3].includes(pair.min), `${pair.note} uses min=${pair.min}`);
  }
  // The pairs that actually regressed during this review stay in the list.
  const notes = contrast.PAIRS.map((pair) => pair.note);
  for (const required of [
    "正文 on surface",
    "主按钮白字 on accent-solid",
    "元数据 on surface-2",
    "控件边框 on surface-3",
    "危险徽标 on danger-soft",
  ]) {
    assert.ok(notes.includes(required), `missing pair: ${required}`);
  }
  // Decorative separators are reported, never scored.
  assert.ok(contrast.EXEMPT.length >= 1);
});

test("the review's after-fix table still matches the measured ratios", () => {
  // §4.2 quotes numbers from this script. A token edit that still passes the AA
  // bar would silently make that table lie, so every ratio printed there must
  // be one this run actually produced.
  const review = readFileSync(join(repo, "docs", "project", "autotest-ui-ergonomics-review.md"), "utf8");
  const start = review.indexOf("**改后");
  const end = review.indexOf("### 4.3");
  assert.ok(start !== -1 && end > start, "§4.2 after-fix table not found");
  const table = review.slice(start, end);
  const quoted = [...table.matchAll(/(\d+\.\d+):1/g)].map((match) => match[1]);
  assert.ok(quoted.length >= 15, `expected the table's ratios, found ${quoted.length}`);
  const measured = new Set([...contrast.check().rows, ...contrast.check().exempt].map((row) => row.ratio.toFixed(2)));
  const stale = [...new Set(quoted)].filter((value) => !measured.has(value));
  assert.deepEqual(stale, [], `§4.2 quotes ratios the current tokens no longer produce: ${stale.join(", ")}`);
});

