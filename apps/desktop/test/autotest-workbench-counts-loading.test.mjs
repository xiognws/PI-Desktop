/**
 * 执行详情页的读数在请求回来之前是「—」，不是 0。
 *
 * 走到这一页时 `execution` 还是 null，直接用 `counts` 回退到 passed/failed/skipped=0：
 * 一条失败的执行在头两百毫秒里会被读成「失败 0」。读数只用 shownCounts。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const detail = join(repo, "services", "autotest", "ui", "src", "views", "ExecutionDetail.vue");

test("execution detail shows — for counts until the execution is loaded", () => {
  const source = readFileSync(detail, "utf8");
  assert.match(source, /const countsReady = computed\(/, "there is an explicit loaded check");
  assert.match(source, /\{\{ shownCounts\.pass \}\}/);
  assert.match(source, /\{\{ shownCounts\.fail \}\}/);
  assert.doesNotMatch(
    source,
    /\{\{ counts\.pass \}\}/,
    "rendering the raw counter would flash 0 for a failed run before the fetch returns",
  );
});
