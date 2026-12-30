/**
 * Batch actions on the workflow-runs page (运行记录).
 *
 * A run is a seven-step record, not a replayable unit, so this page has no
 * 「重跑」: batching means dispatching 「执行用例」 or 「生成报告」 for several runs
 * in a row. The rule that matters is in lib/batchOutcome.ts - one failed pick
 * must turn the whole summary into an error, never a clean "已为 3 个运行投递执行".
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const uiRoot = join(repo, "services", "autotest", "ui", "src");
const batch = await import(pathToFileURL(join(uiRoot, "lib", "batchOutcome.ts")).href);

test("all-success summaries name the verb and the count", () => {
  assert.deepEqual(batch.batchOutcomeSummary("execute", 3, 0), {
    ok: true,
    text: "已为 3 个运行投递执行",
  });
  assert.deepEqual(batch.batchOutcomeSummary("report", 2, 0), {
    ok: true,
    text: "已为 2 个运行生成报告",
  });
});

test("one failed pick makes it an error, with both numbers", () => {
  assert.deepEqual(batch.batchOutcomeSummary("execute", 3, 1), {
    ok: false,
    text: "已投递执行 2 个，1 个没成功",
  });
  assert.deepEqual(batch.batchOutcomeSummary("report", 3, 1), {
    ok: false,
    text: "已生成报告 2 个，1 个没成功",
  });
});

test("everything failed says so instead of counting zero successes", () => {
  assert.deepEqual(batch.batchOutcomeSummary("execute", 2, 2), {
    ok: false,
    text: "选中的 2 个运行都没能投递",
  });
  assert.deepEqual(batch.batchOutcomeSummary("report", 1, 1), {
    ok: false,
    text: "选中的 1 个运行都没能生成",
  });
});

test("the runs page wires selection, batch actions and the summary", () => {
  const page = readFileSync(join(uiRoot, "views", "Runs.vue"), "utf8");
  assert.match(page, /key: 'select'/, "the runs table needs a checkbox column");
  assert.match(page, /#head-select/, "and a select-all in the header");
  assert.match(page, /#cell-select/, "and one box per row");
  assert.match(page, /批量执行用例/);
  assert.match(page, /批量生成报告/);
  assert.match(page, /batchOutcomeSummary/);
  // Selection must be dropped when the status filter changes, otherwise a run
  // hidden by the filter still gets dispatched.
  assert.match(page, /watch\(statusFilter,[\s\S]{0,120}selectedIds\.value = \[\]/);
  // Both single-row actions and the batch go through the same core, so a run
  // cannot behave differently depending on which button was pressed.
  assert.match(page, /async function executeRunCore/);
  assert.match(page, /async function generateReportCore/);
  assert.match(page, /startExecution[\s\S]{0,200}executeRunCore\(/);
  assert.match(page, /generateReport[\s\S]{0,200}generateReportCore\(/);
});
