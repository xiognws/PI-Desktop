/**
 * Compare two executions by their case results: after a fix, the question is
 * "what went green, what went red, what stayed red". The engine and host both
 * serve the same `{ execution_id, cases }` payload; the list's batch bar hands
 * two ids to /project/:id/compare and the view joins them by case_id.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const uiRoot = join(root, "services", "autotest", "ui", "src");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const rules = await import(pathToFileURL(join(uiRoot, "lib", "executionCompare.ts")).href);
const stepsRules = await import(pathToFileURL(join(uiRoot, "lib", "executionSteps.ts")).href);
const failJump = await import(pathToFileURL(join(uiRoot, "lib", "failJump.ts")).href);
const executionsPage = read("services", "autotest", "ui", "src", "views", "Executions.vue");
const comparePage = read("services", "autotest", "ui", "src", "views", "ExecutionCompare.vue");
const detailPage = read("services", "autotest", "ui", "src", "views", "ExecutionDetail.vue");
const casesPage = read("services", "autotest", "ui", "src", "views", "Cases.vue");
const stepsRulesSource = read("services", "autotest", "ui", "src", "lib", "executionSteps.ts");
const router = read("services", "autotest", "ui", "src", "router", "index.ts");
const hostExecutions = read("crates", "host-core", "src", "autotest", "executions.rs");
const engineExecutions = read("crates", "autotest-core", "src", "api", "executions.rs");

test("the diff joins by case_id and names each kind of change", () => {
  assert.equal(rules.isPassingResult("通过"), true);
  assert.equal(rules.isPassingResult("pass"), true);
  assert.equal(rules.isPassingResult("失败"), false);
  assert.equal(rules.isPassingResult(""), false);

  const rows = rules.compareExecutions(
    [
      { case_id: "fixed_case", result: "失败" },
      { case_id: "red_case", result: "通过" },
      { case_id: "still_red", result: "失败" },
      { case_id: "only_before", result: "通过" },
    ],
    [
      { case_id: "fixed_case", result: "通过" },
      { case_id: "red_case", result: "失败" },
      { case_id: "still_red", result: "异常" },
      { case_id: "only_after", result: "pass" },
    ],
  );
  const byId = Object.fromEntries(rows.map((row) => [row.case_id, row.change]));
  assert.equal(byId.fixed_case, "fixed");
  assert.equal(byId.red_case, "regressed");
  assert.equal(byId.still_red, "still-failing");
  assert.equal(byId.only_before, "only-before");
  assert.equal(byId.only_after, "only-after");
  assert.deepEqual(rules.compareSummary(rows), {
    fixed: 1,
    regressed: 1,
    stillFailing: 1,
    onlyBefore: 1,
    onlyAfter: 1,
  });
  assert.deepEqual(rules.compareExecutions([], []), []);
  assert.match(rules.CHANGE_LABEL.regressed, /[\u4e00-\u9fff]/);
});

test("the list offers the comparison only when exactly two rows are ticked", () => {
  assert.match(executionsPage, /v-if="selectedIds\.length === 2"/);
  assert.match(executionsPage, /对比这两次/);
  assert.match(executionsPage, /@click="compareSelected"/);
  assert.match(
    executionsPage,
    /path: `\/project\/\$\{projectId\}\/compare`[\s\S]{0,120}query: \{ a: String\(a\), b: String\(b\) \}/,
  );
  assert.match(router, /path: 'compare',[\s\S]{0,140}ExecutionCompare/);
});

test("the compare view reads both payloads through host or route", () => {
  assert.match(comparePage, /hostRead<\{ cases\?: CaseResult\[\] \}>\('autotest\.executions\.cases'/);
  assert.match(
    comparePage,
    /\/api\/projects\/\$\{projectId\}\/executions\/\$\{executionId\}\/cases`/,
  );
  assert.match(
    comparePage,
    /Promise\.all\(\[\s*loadOne\(beforeId\.value\),\s*loadOne\(afterId\.value\),\s*loadOneMeta\(beforeId\.value\),\s*loadOneMeta\(afterId\.value\),\s*\]\)/,
  );
  assert.match(comparePage, /data-compare-table/);
  assert.match(comparePage, /CHANGE_LABEL\[row\.change\]/);
  assert.match(comparePage, /:class="summary\.regressed \? 'text-danger' : 'text-fg'"/);
});

test("the compare view triages the later execution in place", () => {
  assert.match(
    comparePage,
    /hostRead<\{ execution\?: ExecutionRow; events\?: RunStepEvent\[\] \}>\(\s*'autotest\.executions\.get'/,
  );
  assert.match(comparePage, /\/api\/projects\/\$\{projectId\}\/executions\/\$\{executionId\}`/);
  assert.match(
    comparePage,
    /\/api\/projects\/\$\{projectId\}\/executions\/\$\{afterId\.value\}\/verdict`[\s\S]{0,120}method: 'PUT'/,
  );
  assert.match(
    comparePage,
    /\/api\/projects\/\$\{projectId\}\/executions\/\$\{afterId\.value\}\/defect`[\s\S]{0,140}method: 'POST'/,
  );
  assert.match(comparePage, /data-compare-triage/);
  assert.match(comparePage, /v-if="showTriageCard"/);
  assert.match(comparePage, /isFailureStatus\(afterExecution\.value\?\.status\)/);
  assert.match(comparePage, /compareFailureLine\(summary\.value\)/);
  assert.match(comparePage, /defectIdOf\(afterVerdict\.value\)/);
  assert.match(comparePage, /data-defect-link/);
  assert.match(comparePage, /name="compare-verdict"/);
  assert.match(comparePage, /styleOf\(EXECUTION_STATUS, beforeExecution\.status\)/);
  assert.match(comparePage, /const afterVerdict = computed<ExecutionVerdict>/);
});

test("the triage prompt names what failed in the later run", () => {
  assert.equal(
    rules.compareFailureLine({ fixed: 3, regressed: 0, stillFailing: 0, onlyBefore: 0, onlyAfter: 0 }),
    "",
  );
  assert.match(
    rules.compareFailureLine({ fixed: 0, regressed: 1, stillFailing: 0, onlyBefore: 0, onlyAfter: 0 }),
    /新增失败 1 条/,
  );
  assert.match(
    rules.compareFailureLine({ fixed: 2, regressed: 1, stillFailing: 3, onlyBefore: 0, onlyAfter: 0 }),
    /新增失败 1 条、仍然失败 3 条/,
  );
  assert.doesNotMatch(
    rules.compareFailureLine({ fixed: 2, regressed: 1, stillFailing: 0, onlyBefore: 0, onlyAfter: 0 }),
    /仍然失败/,
  );
});

test("only-changed keeps the rows that differ and drops the unchanged ones", () => {
  const rows = rules.compareExecutions(
    [
      { case_id: "a", result: "失败" },
      { case_id: "b", result: "通过" },
      { case_id: "c", result: "失败" },
      { case_id: "d", result: "通过" },
      { case_id: "e", result: "通过" },
    ],
    [
      { case_id: "a", result: "通过" },
      { case_id: "b", result: "失败" },
      { case_id: "c", result: "失败" },
      { case_id: "d", result: "通过" },
      { case_id: "f", result: "通过" },
    ],
  );
  const byId = Object.fromEntries(rows.map((row) => [row.case_id, row]));
  assert.equal(rules.isChangedRow(byId.a), true);
  assert.equal(rules.isChangedRow(byId.b), true);
  assert.equal(rules.isChangedRow(byId.c), false);
  assert.equal(rules.isChangedRow(byId.d), false);
  assert.equal(rules.changedCount(rows), 4);
  assert.deepEqual(
    rules.filterCompareRows(rows, true).map((row) => row.case_id),
    ["a", "b", "e", "f"],
  );
  assert.equal(rules.filterCompareRows(rows, false).length, 6);
  assert.deepEqual(rules.filterCompareRows([], true), []);
});

test("the compare view keeps the only-changed toggle in the URL", () => {
  assert.match(comparePage, /String\(route\.query\.changed \?\? ''\) === '1'/);
  assert.match(comparePage, /query\.changed = '1'/);
  assert.match(comparePage, /router\.replace\(\{ query \}\)/);
  assert.match(
    comparePage,
    /filterCompareRows\(\s*filterByChange\(rows\.value, changeFilter\.value\),\s*onlyChanged\.value,?\s*\)/,
  );
  assert.match(comparePage, /changedCount\(rows\.value\)/);
  assert.match(comparePage, /v-for="row in visibleRows"/);
  assert.match(comparePage, /:aria-pressed="onlyChanged"/);
  assert.match(comparePage, /data-compare-no-change/);
  assert.match(comparePage, /只看有变化/);
});

test("the comparison report is Markdown a reader can paste elsewhere", () => {
  const rows = rules.compareExecutions(
    [
      { case_id: "TC|01", result: "失败" },
      { case_id: "TC-02", result: "通过" },
      { case_id: "TC-03", result: "失败" },
      { case_id: "TC-04", result: "通过" },
    ],
    [
      { case_id: "TC|01", result: "通过" },
      { case_id: "TC-02", result: "失败" },
      { case_id: "TC-03", result: "失败" },
      { case_id: "TC-05", result: "通过" },
    ],
  );
  const report = rules.compareReportMarkdown({
    beforeId: "12",
    afterId: "15",
    rows,
    summary: rules.compareSummary(rows),
  });
  const lines = report.split("\n");
  assert.equal(lines[0], "# 执行对比 #12 → #15");
  assert.ok(report.includes("- 转绿 1"));
  assert.ok(report.includes("- 新增失败 1"));
  assert.ok(report.includes("- 仍然失败 1"));
  assert.ok(report.includes("- 两次都有 3"));
  assert.ok(report.includes("| 用例 | 前一次 | 后一次 | 变化 |"));
  assert.ok(report.includes("| --- | --- | --- | --- |"));
  assert.ok(report.includes("| TC\\|01 | 失败 | 通过 | 转绿 |"));
  assert.ok(report.includes("| TC-04 | 通过 | — | 仅前一次 |"));
  assert.ok(report.includes("| TC-05 | — | 通过 | 仅后一次 |"));
  assert.ok(report.endsWith("\n"));
  assert.equal(lines.filter((line) => line.startsWith("| TC")).length, rows.length);
  assert.equal(rules.compareReportName("12", "15"), "compare-12-15.md");
  assert.equal(rules.compareReportName("", ""), "compare-a-b.md");
  const withSteps = rules.compareReportMarkdown({
    beforeId: "12",
    afterId: "15",
    rows,
    summary: rules.compareSummary(rows),
    failedSteps: [
      { label: "断言输出", status: "fail", durationMs: 30.4, detail: "mismatch\nline2", failedBefore: true },
      { label: "收尾", status: "unavailable" },
    ],
  });
  assert.ok(withSteps.includes("\n## 后一次失败的步骤\n"));
  assert.ok(withSteps.includes("- 断言输出（fail，30 ms） — 上次也失败"));
  assert.ok(withSteps.includes("  - 说明：mismatch line2"));
  assert.ok(withSteps.includes("- 收尾（unavailable） — 上次没失败"));
  assert.equal(report.includes("后一次失败的步骤"), false);
  const withVerdict = rules.compareReportMarkdown({
    beforeId: "12",
    afterId: "15",
    rows,
    summary: rules.compareSummary(rows),
    verdict: { label: "产品缺陷", note: "对比后确认是产品缺陷\n第二行" },
  });
  assert.ok(withVerdict.includes("- 后一次归因：产品缺陷 — 对比后确认是产品缺陷 第二行"));
  assert.ok(withVerdict.indexOf("- 后一次归因") < withVerdict.indexOf("| 用例 | 前一次 | 后一次 | 变化 |"));
  assert.ok(
    rules
      .compareReportMarkdown({
        beforeId: "1",
        afterId: "2",
        rows: [],
        summary: rules.compareSummary([]),
        verdict: {},
      })
      .includes("- 后一次归因：未归因"),
  );
  assert.equal(report.includes("后一次归因"), false);
  assert.equal(
    rules
      .compareReportMarkdown({
        beforeId: "1",
        afterId: "2",
        rows: [],
        summary: rules.compareSummary([]),
        failedSteps: [],
      })
      .includes("后一次失败的步骤"),
    false,
  );
  assert.equal(
    rules.compareReportMarkdown({
      beforeId: "1",
      afterId: "2",
      rows: [],
      summary: rules.compareSummary([]),
    }),
    [
      "# 执行对比 #1 → #2",
      "",
      "- 转绿 0",
      "- 新增失败 0",
      "- 仍然失败 0",
      "- 两次都有 0",
      "",
      "| 用例 | 前一次 | 后一次 | 变化 |",
      "| --- | --- | --- | --- |",
      "",
    ].join("\n"),
  );
});

test("the compare view downloads the report as Markdown", () => {
  assert.match(comparePage, /data-compare-export/);
  assert.match(comparePage, /导出 Markdown/);
  assert.match(comparePage, /:disabled="loading \|\| !rows\.length \|\| exporting"/);
  assert.match(comparePage, /compareReportMarkdown\(\{/);
  assert.match(comparePage, /rows: rows\.value,/);
  assert.match(comparePage, /summary: summary\.value,/);
  assert.match(comparePage, /failedSteps: afterFailedSteps\.value,/);
  assert.match(comparePage, /label: afterKind \? styleOf\(FAILURE_VERDICT, afterKind\)\.label : ''/);
  assert.match(comparePage, /note: String\(afterVerdict\.value\?\.note \?\? ''\),/);
  assert.match(comparePage, /compareReportName\(beforeId\.value, afterId\.value\)/);
  assert.match(comparePage, /type: 'text\/markdown;charset=utf-8'/);
  assert.match(comparePage, /link\.download = filename/);
  assert.match(comparePage, /toast\.success\(`已导出对比报告：\$\{filename\}`\)/);
  assert.match(comparePage, /announce\(`对比报告已导出：\$\{filename\}`\)/);
  assert.match(comparePage, /if \(exporting\.value \|\| !rows\.value\.length\) return/);
});

test("a compare row links to that case's drawer on the cases page", () => {
  assert.match(comparePage, /:to="`\/project\/\$\{projectId\}\/cases\?case=\$\{row\.case_id\}`"/);
  assert.match(comparePage, /打开用例 \$\{row\.case_id\} 的详情/);
  assert.match(casesPage, /typeof route\.query\.case === 'string'/);
  assert.match(casesPage, /cases\.value\.find\(\(c\) => String\(c\.id\) === wanted\)/);
  assert.match(casesPage, /if \(found\) await openDetail\(found\)/);
  assert.match(casesPage, /toast\.error\(`找不到用例 \$\{wanted\}/);
  assert.match(casesPage, /let queryCaseHandled = false/);
  assert.match(casesPage, /if \(wanted && !queryCaseHandled\)/);
});

test("the summary cards filter the table to their own class", () => {
  const rows = rules.compareExecutions(
    [
      { case_id: "a", result: "失败" },
      { case_id: "b", result: "通过" },
      { case_id: "c", result: "失败" },
      { case_id: "d", result: "通过" },
      { case_id: "e", result: "通过" },
    ],
    [
      { case_id: "a", result: "通过" },
      { case_id: "b", result: "失败" },
      { case_id: "c", result: "失败" },
      { case_id: "d", result: "通过" },
      { case_id: "f", result: "通过" },
    ],
  );
  assert.equal(rules.parseChangeFilter("regressed"), "regressed");
  assert.equal(rules.parseChangeFilter("both"), "both");
  assert.equal(rules.parseChangeFilter("still-passing"), "");
  assert.equal(rules.parseChangeFilter("nonsense"), "");
  assert.equal(rules.parseChangeFilter(undefined), "");
  assert.equal(rules.changeFilterLabel("still-failing"), "仍然失败");
  assert.equal(rules.changeFilterLabel("both"), "两次都有");
  assert.deepEqual(rules.filterByChange(rows, "fixed").map((row) => row.case_id), ["a"]);
  assert.deepEqual(rules.filterByChange(rows, "regressed").map((row) => row.case_id), ["b"]);
  assert.deepEqual(rules.filterByChange(rows, "still-failing").map((row) => row.case_id), ["c"]);
  assert.deepEqual(rules.filterByChange(rows, "both").map((row) => row.case_id), ["a", "b", "c", "d"]);
  assert.deepEqual(rules.filterByChange(rows, "only-after").map((row) => row.case_id), ["f"]);
  assert.equal(rules.filterByChange(rows, "").length, 6);
});

test("the compare view keeps a chosen class in the URL", () => {
  assert.match(comparePage, /parseChangeFilter\(route\.query\.change\)/);
  assert.match(comparePage, /filterByChange\(rows\.value, changeFilter\.value\)/);
  assert.match(comparePage, /query\.change = kind/);
  assert.match(comparePage, /delete query\.changed/);
  assert.match(comparePage, /data-change-filter="fixed"/);
  assert.match(comparePage, /data-change-filter="regressed"/);
  assert.match(comparePage, /data-change-filter="still-failing"/);
  assert.match(comparePage, /data-change-filter="both"/);
  assert.match(comparePage, /:aria-pressed="changeFilter === 'still-failing'"/);
  assert.match(comparePage, /data-change-clear/);
  assert.match(comparePage, /applyChangeFilter\(changeFilter\)/);
  assert.match(comparePage, /这两次执行里没有「\{\{ changeFilterLabel\(changeFilter\) \}\}」的用例/);
});

test("the case drawer compares the two most recent runs", () => {
  assert.equal(rules.lastTwoExecutionIds([]), null);
  assert.equal(rules.lastTwoExecutionIds([{ execution_id: 7 }]), null);
  assert.equal(rules.lastTwoExecutionIds([{ execution_id: "" }, { execution_id: null }]), null);
  assert.deepEqual(
    rules.lastTwoExecutionIds([{ execution_id: 9 }, { execution_id: 4 }, { execution_id: 2 }]),
    { before: "4", after: "9" },
  );
  assert.deepEqual(
    rules.lastTwoExecutionIds([{ execution_id: "x" }, { execution_id: "y" }]),
    { before: "y", after: "x" },
  );
});

test("the case drawer links the last two runs to the compare page", () => {
  assert.match(casesPage, /lastTwoExecutionIds\(caseHistory\.value\)/);
  assert.match(casesPage, /v-if="caseComparePair"/);
  assert.match(casesPage, /data-case-compare/);
  assert.match(casesPage, /path: `\/project\/\$\{projectId\}\/compare`/);
  assert.match(casesPage, /query: \{ a: caseComparePair\.before, b: caseComparePair\.after \}/);
  assert.match(casesPage, /对比最近两次执行 #\$\{caseComparePair\.before\} → #\$\{caseComparePair\.after\}/);
});

test("step rows come from one rule for the detail page and the compare view", () => {
  const events = [
    { type: "run.start" },
    { type: "step.start", stepId: "s1", label: "起进程" },
    { type: "step.end", stepId: "s1", status: "pass", durationMs: 12 },
    { type: "step.start", stepId: "s2", label: "断言输出" },
    {
      type: "step.end",
      stepId: "s2",
      status: "fail",
      durationMs: 30,
      detail: { stderr: "  mismatch  ", error: "ignored" },
    },
    { type: "step.end", stepId: "s3", status: "unavailable", durationMs: 5, detail: { error: "no adapter" } },
    { type: "step.start", stepId: "s4", label: "还在跑" },
    { type: "step.end", stepId: "s5", status: "fail", detail: { stderr: "   " } },
  ];
  const rows = stepsRules.stepsFromEvents(events);
  assert.deepEqual(
    rows.map((row) => [row.id, row.label, row.status]),
    [
      ["s1", "起进程", "pass"],
      ["s2", "断言输出", "fail"],
      ["s3", "s3", "unavailable"],
      ["s4", "还在跑", "running"],
      ["s5", "s5", "fail"],
    ],
  );
  assert.equal(rows[1].durationMs, 30);
  assert.equal(rows[1].detail, "mismatch");
  assert.equal(rows[2].detail, "no adapter");
  assert.equal(rows[4].detail, "");
  assert.deepEqual(stepsRules.stepsFromEvents([]), []);
  assert.deepEqual(stepsRules.stepsFromEvents(undefined), []);
  const failed = failJump.failedSteps(rows).map((row) => row.id);
  assert.deepEqual(failed, ["s2", "s3", "s4", "s5"]);
});

test("both views take their step rows from executionSteps", () => {
  assert.match(detailPage, /stepsFromEvents\(events\.value\)/);
  assert.match(detailPage, /import \{ stepsFromEvents, type StepRow \} from '@\/lib\/executionSteps'/);
  assert.doesNotMatch(detailPage, /started\.set\(/);
  assert.match(comparePage, /markFailedBefore\(failedSteps\(stepsFromEvents\(afterEvents\.value\)\), beforeFailedIds\)/);
  assert.match(
    comparePage,
    /new Set\(\s*failedSteps\(stepsFromEvents\(beforeEvents\.value\)\)\.map\(\(step\) => step\.id\),?\s*\)/,
  );
  assert.match(comparePage, /beforeEvents\.value = leftMeta\.events/);
  assert.match(comparePage, /events: payload\?\.events \?\? \[\]/);
  assert.match(comparePage, /data-compare-failed-steps/);
  assert.match(comparePage, /后一次失败的步骤/);
  assert.match(comparePage, /styleOf\(RUN_RESULT, step\.status\)/);
  assert.match(comparePage, /:data-step-failed-before="step\.failedBefore \? 'true' : 'false'"/);
  assert.match(comparePage, /上次也失败/);
  assert.match(comparePage, /上次没失败/);
});

test("failed steps say whether the same step failed in the earlier run", () => {
  const before = [
    { type: "step.start", stepId: "s1", label: "起进程" },
    { type: "step.end", stepId: "s1", status: "pass" },
    { type: "step.start", stepId: "s2", label: "断言输出" },
    { type: "step.end", stepId: "s2", status: "fail" },
  ];
  const after = [
    { type: "step.start", stepId: "s1", label: "起进程" },
    { type: "step.end", stepId: "s1", status: "pass" },
    { type: "step.start", stepId: "s2", label: "断言输出" },
    { type: "step.end", stepId: "s2", status: "fail" },
    { type: "step.start", stepId: "s3", label: "收尾" },
    { type: "step.end", stepId: "s3", status: "unavailable" },
  ];
  const rows = stepsRules.markFailedBefore(
    failJump.failedSteps(stepsRules.stepsFromEvents(after)),
    new Set(failJump.failedSteps(stepsRules.stepsFromEvents(before)).map((step) => step.id)),
  );
  assert.deepEqual(
    rows.map((row) => [row.id, row.failedBefore]),
    [
      ["s2", true],
      ["s3", false],
    ],
  );
  const withNothingBefore = stepsRules.markFailedBefore(
    failJump.failedSteps(stepsRules.stepsFromEvents(after)),
    new Set(),
  );
  assert.equal(withNothingBefore.length, 2);
  assert.equal(withNothingBefore.every((row) => row.failedBefore === false), true);
  assert.deepEqual(
    stepsRules.markFailedBefore(
      failJump.failedSteps(stepsRules.stepsFromEvents([])),
      new Set(failJump.failedSteps(stepsRules.stepsFromEvents(before)).map((step) => step.id)),
    ),
    [],
  );
  assert.doesNotMatch(stepsRulesSource, /from '\.\/failJump'/);
});

test("engine and host expose the same case-result payload", () => {
  for (const [name, source] of [
    ["engine", engineExecutions],
    ["host", hostExecutions],
  ]) {
    assert.match(source, /"execution_id": execution_id, "cases": cases/, `${name} envelope`);
    assert.match(source, /case_id, result, duration_ms, error_message, attempt/, `${name} columns`);
  }
});

test("the execution list gives every row its own compare-with-previous link", () => {
  const rows = [{ id: 9 }, { id: 7 }, { id: 5 }];
  assert.deepEqual(rules.previousExecutionMap(rows), { 9: "7", 7: "5" });
  // The oldest row has no neighbour, so no entry; `execution_id` rows read the same.
  assert.deepEqual(rules.previousExecutionMap([{ id: 9 }, { id: 5 }]), { 9: "5" });
  assert.deepEqual(rules.previousExecutionMap([{ execution_id: 3 }, { execution_id: 2 }]), {
    3: "2",
  });
  assert.deepEqual(rules.previousExecutionMap([]), {});
  // Every entry agrees with the single-row helper the detail page uses.
  for (const [current, previous] of Object.entries(rules.previousExecutionMap(rows))) {
    assert.equal(rules.previousExecutionId(rows, current), previous);
  }
  // The list page wires it: map from the unfiltered list, link per row, same href.
  assert.match(executionsPage, /previousExecutionMap\(executions\.value\)/);
  assert.match(executionsPage, /data-row-compare/);
  assert.match(executionsPage, /compareHref\(projectId, previousOf\[String\(row\.id\)\], String\(row\.id\)\)/);
  assert.match(executionsPage, /v-if="previousOf\[String\(row\.id\)\]"/);
  // The row itself opens the detail on click, so the link has to stop that.
  assert.match(executionsPage, /data-row-compare[\s\S]{0,200}@click\.stop/);
});

test("the execution detail links the run right before this one", () => {
  const rows = [{ id: 9 }, { id: 7 }, { id: 5 }];
  assert.equal(rules.previousExecutionId(rows, "7"), "5", "the older neighbour, not the newer one");
  assert.equal(rules.previousExecutionId(rows, 9), "7");
  // Oldest, unknown or empty: nothing to compare with.
  assert.equal(rules.previousExecutionId(rows, "5"), null);
  assert.equal(rules.previousExecutionId(rows, "4"), null);
  assert.equal(rules.previousExecutionId([], "9"), null);
  assert.equal(rules.previousExecutionId(rows, ""), null);
  // Rows that carry `execution_id` instead of `id` read the same.
  assert.equal(rules.previousExecutionId([{ execution_id: 3 }, { execution_id: 2 }], "3"), "2");

  assert.equal(rules.compareHref("proj_1", "5", "7"), "/project/proj_1/compare?a=5&b=7");
  // The detail page wires it: one list read per visit, link only when there is one.
  assert.match(detailPage, /previousExecutionId\(data\?\.executions \?\? \[\], executionId\.value\)/);
  assert.match(detailPage, /:to="compareHref\(projectId, previousId, executionId\)"/);
  assert.match(detailPage, /data-compare-previous/);
  assert.match(detailPage, /v-if="previousId"/);
  assert.match(detailPage, /void loadPrevious\(\)/);
});
