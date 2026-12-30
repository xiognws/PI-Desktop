/**
 * The screenshot pass lives in the repo (scripts/autotest-ui-shots.mjs), not in
 * the scratch dir: the review's §1/§7 pointed at a pruned file, so "before/after
 * screenshots" was a step nobody could run.
 *
 * This guard keeps it honest: every route the router declares must be captured,
 * and the manifest/compare halves that make a before/after pass meaningful must
 * stay. Adding a page to the workbench without adding it to the capture list
 * fails here rather than being noticed months later.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const script = readFileSync(join(repo, "scripts", "autotest-ui-shots.mjs"), "utf8");
const router = readFileSync(
  join(repo, "services", "autotest", "ui", "src", "router", "index.ts"),
  "utf8",
);
const review = readFileSync(
  join(repo, "docs", "project", "autotest-ui-ergonomics-review.md"),
  "utf8",
);

test("every routed page is in the capture list", () => {
  const paths = [...router.matchAll(/path:\s*'([^']*)'/g)]
    .map((match) => match[1])
    .filter((value) => value && !value.includes("pathMatch") && value !== "");
  // ':id' / ':scriptId' routes are captured with a seeded id; the static prefix
  // is what has to show up in the script's page table.
  const wanted = [...new Set(paths.map((value) => value.split("/")[0]))];
  const missing = wanted.filter((segment) => !new RegExp(`/${segment}\\b`).test(script));
  assert.deepEqual(missing, [], `routes missing from the capture list: ${missing.join(", ")}`);
  assert.match(script, /'01-home', '\/'/, "the home page (outside the project layout) must be captured");
});

test("the capture run is self-checking and keeps a manifest", () => {
  assert.match(script, /manifest\.json/, "without a manifest there is nothing to compare");
  assert.match(script, /pageerror/, "a page that throws must fail the capture, not just get a png");
  assert.match(script, /--compare/, "the before/after half must stay");
  assert.match(script, /channel:\s*'msedge'/, "it uses the machine's headless Edge, like the walkthrough");
  assert.match(script, /AUTOTEST_DATA_DIR/, "it must run against its own sandbox data dir");
});

test("the review points at the repo script, not a scratch path", () => {
  assert.match(review, /node scripts\/autotest-ui-shots\.mjs/);
  assert.ok(
    !review.includes("scratch/autotest_ui_shots.mjs"),
    "the review still references the pruned scratch script",
  );
});
