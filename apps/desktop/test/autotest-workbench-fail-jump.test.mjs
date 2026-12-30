/**
 * `f` jumps between the non-pass steps of an execution (review #12).
 *
 * `failedSteps` keeps the same rule as the 「只看失败」 filter (status !== 'pass'), so
 * the jump target set and what the user sees when they filter can never disagree.
 * `cycleIndex` is a ring: on a 40-step execution, walking off the end has to come
 * back to the first failure instead of stopping dead.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const uiRoot = join(root, "services", "autotest", "ui", "src");
const jump = await import(pathToFileURL(join(uiRoot, "lib", "failJump.ts")).href);

test("failed steps are everything that is not a pass, in order", () => {
  const steps = [
    { id: "a", status: "pass" },
    { id: "b", status: "fail" },
    { id: "c", status: "skip" },
    { id: "d", status: "unavailable" },
    { id: "e", status: "pass" },
  ];
  assert.deepEqual(
    jump.failedSteps(steps).map((s) => s.id),
    ["b", "c", "d"],
  );
  assert.deepEqual(jump.failedSteps([]), []);
});

test("the cursor wraps around instead of stopping at the last failure", () => {
  assert.equal(jump.cycleIndex(-1, 3), 0); // first press
  assert.equal(jump.cycleIndex(0, 3), 1);
  assert.equal(jump.cycleIndex(1, 3), 2);
  assert.equal(jump.cycleIndex(2, 3), 0); // back to the first
});

test("no failures means no target, and a stale cursor restarts", () => {
  assert.equal(jump.cycleIndex(-1, 0), -1);
  assert.equal(jump.cycleIndex(0, 0), -1);
  // The step list changed under the cursor (a rerun replaced the failures).
  assert.equal(jump.cycleIndex(7, 2), 0);
  assert.equal(jump.cycleIndex(1.5, 2), 0);
});

test("the detail page wires f to the cycle and ignores it while typing", () => {
  const page = readFileSync(join(uiRoot, "views", "ExecutionDetail.vue"), "utf8");
  assert.match(page, /from '@\/lib\/failJump'/);
  assert.match(page, /event\.key !== 'f'/);
  assert.match(page, /typingTarget\(event\.target\)/);
  assert.match(page, /aria-modal="true"/, "shortcuts must not fire while a dialog is open");
  assert.match(page, /data-step-id/, "the jump target needs a stable handle in the DOM");
  assert.match(page, /跳下一个失败/, "the shortcut has to be discoverable on the page");
});
