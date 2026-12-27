/**
 * Rerun rules: which case(s) an execution ran, and which executions a rerun created.
 *
 * `lib/rerunRules.ts` holds the pure half of the rerun path so it can be imported
 * directly here (Node strips the types); the IO half (`lib/rerun.ts`) needs the host
 * bridge or a live engine and is exercised by `scripts/autotest-ui-check.mjs`
 * (`rerun_from_detail`, `executions_row_rerun`).
 *
 * The rule that matters: a rerun is addressed by case id, and today's execution rows
 * only carry it in their events — `run.start.caseIds` for new records, per-event
 * `caseId` for older ones. If that rule regresses, the row button silently reruns
 * nothing or the wrong case.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const uiRoot = join(root, "services", "autotest", "ui", "src");
const rules = await import(pathToFileURL(join(uiRoot, "lib", "rerunRules.ts")).href);

test("run.start.caseIds wins, order kept, duplicates collapsed", () => {
  const ids = rules.caseIdsFromEvents([
    { type: "run.start", caseIds: ["case_b", "case_a"] },
    { type: "step.start", caseId: "case_b" },
    { type: "case.end", caseId: "case_a" },
  ]);
  assert.deepEqual(ids, ["case_b", "case_a"]);
});

test("records written before caseIds fall back to the per-event caseId", () => {
  const ids = rules.caseIdsFromEvents([
    { type: "run.start" },
    { type: "step.start", caseId: "case_old" },
    { type: "case.end", caseId: "case_old" },
  ]);
  assert.deepEqual(ids, ["case_old"]);
});

test("an execution with no case in its events yields no rerun target", () => {
  assert.deepEqual(rules.caseIdsFromEvents([{ type: "run.start" }, { type: "run.end" }]), []);
});

test("new execution ids come from the runs array and skip non-numbers", () => {
  const ids = rules.newExecutionIds({
    runs: [{ execution_id: 7 }, { execution_id: 9 }, {}, { execution_id: "x" }],
  });
  assert.deepEqual(ids, [7, 9]);
  assert.deepEqual(rules.newExecutionIds({}), []);
});

test("verdict words match what the pages say", () => {
  assert.equal(rules.verdictWord("pass"), "通过");
  assert.equal(rules.verdictWord("fail"), "失败");
  assert.equal(rules.verdictWord("skip"), "完成");
  assert.equal(rules.verdictWord(undefined), "完成");
});

test("batch rerun summary: success only when every pick reran", () => {
  assert.deepEqual(rules.batchRerunSummary(2, [7, 8], 0), { ok: true, text: "已重跑 2 次执行，新生成 #7 #8" });
  assert.deepEqual(rules.batchRerunSummary(1, [], 0), { ok: true, text: "已重跑 1 次执行" });
  // One pick could not be rerun: the toast must not read like a clean success.
  assert.deepEqual(rules.batchRerunSummary(3, [9], 1), { ok: false, text: "已重跑 2 次，1 次未成功" });
  assert.deepEqual(rules.batchRerunSummary(2, [], 2), { ok: false, text: "选中的 2 次执行都没能重跑" });
});

test("the executions page offers batch rerun through lib/rerun", () => {
  const page = readFileSync(join(uiRoot, "views", "Executions.vue"), "utf8");
  assert.match(page, /batchRerunSummary/);
  assert.match(page, /批量重跑/);
  assert.match(page, /head-select/, "the header needs a select-all checkbox");
  assert.match(page, /cell-select/, "rows need a checkbox to batch");
  // Selection is cleared when the filter changes, otherwise a hidden row gets rerun.
  assert.match(page, /watch\(listQuery,[\s\S]{0,120}selectedIds\.value = \[\]/);
  // Both paths must refresh the list after rerunning, or the new row never shows up.
  assert.match(page, /async function rerunRow[\s\S]{0,200}await afterRerun\(/);
  assert.match(page, /async function rerunSelected[\s\S]{0,900}await afterRerun\(/);
});

function vueFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...vueFiles(full));
    else if (full.endsWith(".vue")) out.push(full);
  }
  return out;
}

test("pages run a case through lib/rerun instead of their own POST", () => {
  const callers = ["Executions.vue", "ExecutionDetail.vue", "Cases.vue"];
  for (const name of callers) {
    const text = readFileSync(join(uiRoot, "views", name), "utf8");
    assert.match(text, /from '@\/lib\/rerun'/, `${name} must use the shared rerun helper`);
  }
  const ownPosts = [];
  for (const file of vueFiles(uiRoot)) {
    const text = readFileSync(file, "utf8");
    if (/\/cases\/\$\{[^}]+\}\/run/.test(text)) ownPosts.push(relative(uiRoot, file).replace(/\\/g, "/"));
  }
  assert.deepEqual(ownPosts, [], "a page talks to the case-run route directly");
});
