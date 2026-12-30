/**
 * Failure verdicts: the triage decision on a failed execution.
 *
 * A red execution says that it failed and nothing about why; the workbench now
 * records the answer (product bug / automation bug / environment / not a defect)
 * through `PUT /api/projects/:id/executions/:id/verdict` and shows it on the
 * detail and the list. The pure rules live in `lib/verdictRules.ts`, the words in
 * `lib/status.ts` (`FAILURE_VERDICT`); the browser walkthrough
 * (`failure_verdict_is_recorded`) proves the round trip.
 *
 * The rule that matters: an execution only "needs triage" when it actually
 * failed — a passing run without a verdict is not a debt, and the unattributed
 * count on the overview must not inflate with greens.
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

const rules = await import(pathToFileURL(join(uiRoot, "lib", "verdictRules.ts")).href);
const status = await import(pathToFileURL(join(uiRoot, "lib", "status.ts")).href);

const detailPage = read("services", "autotest", "ui", "src", "views", "ExecutionDetail.vue");
const executionsPage = read("services", "autotest", "ui", "src", "views", "Executions.vue");
const overviewPage = read("services", "autotest", "ui", "src", "views", "Overview.vue");
const dbVerdicts = read("crates", "autotest-db", "src", "verdicts.rs");

test("the UI vocabulary is the backend's four kinds, in the same order", () => {
  const block = dbVerdicts.match(/pub const KINDS: \[&str; \d+\] = \[([^\]]*)\]/);
  assert.ok(block, "autotest-db::verdicts::KINDS not found");
  const backend = [...block[1].matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
  assert.deepEqual(Object.keys(status.FAILURE_VERDICT), backend);
  // The rules module keeps no list of its own: one dictionary, one backend list.
  const rulesSource = read("services", "autotest", "ui", "src", "lib", "verdictRules.ts");
  assert.doesNotMatch(rulesSource, /VERDICT_KINDS/);
});

test("every verdict has a Chinese label and a real tone", () => {
  for (const kind of Object.keys(status.FAILURE_VERDICT)) {
    const style = status.styleOf(status.FAILURE_VERDICT, kind);
    assert.match(style.label, /[\u4e00-\u9fff]/, `${kind} needs a Chinese label`);
    assert.ok(["neutral", "accent", "success", "warn", "danger"].includes(style.tone), `${kind} tone`);
  }
  // An unknown kind is shown as-is rather than invented into a known one.
  assert.equal(rules.verdictKind({ kind: "flaky" }), "flaky");
  assert.equal(rules.verdictKind(null), "");
});

test("only a failed execution that has no verdict needs triage", () => {
  assert.equal(rules.needsTriage("失败", null), true);
  assert.equal(rules.needsTriage("无法执行", undefined), true);
  assert.equal(rules.needsTriage("异常", {}), true);
  // Greens and runs still in flight are never a triage debt.
  assert.equal(rules.needsTriage("已完成", null), false);
  assert.equal(rules.needsTriage("执行中", null), false);
  assert.equal(rules.needsTriage("已取消", null), false);
  // Once answered, the failure is no longer unattributed.
  assert.equal(rules.needsTriage("失败", { kind: "product_bug" }), false);
});

test("the unattributed count is failures without a verdict, not rows without one", () => {
  const rows = [
    { status: "已完成", verdict: null },
    { status: "失败", verdict: null },
    { status: "失败", verdict: { kind: "environment" } },
    { status: "无法执行", verdict: null },
    { status: "执行中", verdict: null },
  ];
  assert.equal(rules.unattributedFailures(rows), 2);
  assert.equal(rules.unattributedFailures([]), 0);
});

test("the verdict filter separates unattributed failures from a named kind", () => {
  const failed = { status: "失败", verdict: null };
  const triaged = { status: "失败", verdict: { kind: "automation_bug" } };
  const green = { status: "已完成", verdict: null };
  assert.equal(rules.matchesVerdictFilter(failed, ""), true, "no filter keeps everything");
  assert.equal(rules.matchesVerdictFilter(green, "all"), true);
  assert.equal(rules.matchesVerdictFilter(failed, "unattributed"), true);
  assert.equal(rules.matchesVerdictFilter(triaged, "unattributed"), false);
  assert.equal(rules.matchesVerdictFilter(green, "unattributed"), false);
  assert.equal(rules.matchesVerdictFilter(triaged, "automation_bug"), true);
  assert.equal(rules.matchesVerdictFilter(failed, "automation_bug"), false);
});

test("the detail page records a verdict through the engine route", () => {
  assert.match(detailPage, /\/executions\/\$\{executionId\.value\}\/verdict`/);
  assert.match(detailPage, /method: 'PUT'/);
  assert.match(detailPage, /name="failure-verdict"/, "the four answers are a radio group");
  assert.match(detailPage, /保存归因/);
  assert.match(detailPage, /撤销归因/);
  // The card asks "why" only for a run that really did not pass, plus any run
  // that already carries a decision.
  assert.match(detailPage, /'fail', 'error', 'unavailable'\]\.includes\(runStatus\.value\)/);
  // Options come from the dictionary, not a second hardcoded id list.
  assert.match(detailPage, /Object\.keys\(FAILURE_VERDICT\)/);
});

test("the executions list shows the verdict, counts the gap and filters by it", () => {
  assert.match(executionsPage, /key: 'verdict', label: '归因'/);
  assert.match(executionsPage, /#cell-verdict/);
  assert.match(executionsPage, /未归因/);
  assert.match(executionsPage, /verdict: ''/, "the verdict filter lives in the URL query");
  assert.match(executionsPage, /matchesVerdictFilter\(e, verdictFilter\.value\)/);
  assert.match(executionsPage, /unattributedFailures\(executions\.value\)/);
  // Clearing the filters clears this one too, or the empty state lies.
  assert.match(executionsPage, /function clearExecFilters[\s\S]{0,160}listQuery\.value\.verdict = ''/);
});

test("the breakdown counts failures per verdict, and only failures", () => {
  const rows = [
    { status: "已完成", verdict: null },
    { status: "失败", verdict: null },
    { status: "失败", verdict: { kind: "environment" } },
    { status: "无法执行", verdict: { kind: "environment" } },
    { status: "失败", verdict: { kind: "product_bug" } },
    { status: "执行中", verdict: null },
  ];
  const counts = rules.verdictBreakdown(rows);
  assert.equal(counts.total, 4, "greens and runs in flight are not failures");
  assert.equal(counts.unattributed, 1);
  assert.deepEqual(counts.byKind, { environment: 2, product_bug: 1 });
  // Nothing to report before the first failure.
  assert.deepEqual(rules.verdictBreakdown([{ status: "已完成" }]), {
    total: 0,
    byKind: {},
    unattributed: 0,
  });
});

test("the overview breaks the failures down by verdict and links each bucket", () => {
  assert.match(overviewPage, /verdictBreakdown\(executions\.value\)/);
  assert.match(overviewPage, /executions\?verdict=\$\{kind\}/, "each bucket links to its filter");
  assert.match(overviewPage, /executions\?verdict=unattributed/);
  assert.match(overviewPage, /data-verdict-breakdown/);
});

test("a case row counts as unattributed when its last run was red and untriaged", () => {
  assert.equal(rules.caseNeedsTriage({ last_result: "失败", last_verdict_kind: "" }), true);
  assert.equal(rules.caseNeedsTriage({ last_result: "异常", last_verdict_kind: null }), true);
  assert.equal(rules.caseNeedsTriage({ last_result: "fail", last_verdict_kind: "" }), true);
  // Greens, skips and cases that never ran are not a triage debt.
  assert.equal(rules.caseNeedsTriage({ last_result: "通过", last_verdict_kind: "" }), false);
  assert.equal(rules.caseNeedsTriage({ last_result: "跳过", last_verdict_kind: "" }), false);
  assert.equal(rules.caseNeedsTriage({ last_result: null, last_verdict_kind: null }), false);
  // Once that execution carries a verdict the case stops asking.
  assert.equal(
    rules.caseNeedsTriage({ last_result: "失败", last_verdict_kind: "environment" }),
    false,
  );
  assert.equal(
    rules.unattributedCases([
      { last_result: "失败", last_verdict_kind: "" },
      { last_result: "失败", last_verdict_kind: "product_bug" },
      { last_result: "通过", last_verdict_kind: "" },
      { last_result: null, last_verdict_kind: null },
    ]),
    1,
  );
  assert.equal(rules.unattributedCases([]), 0);
});

test("the case list header links its unattributed cases to the execution filter", () => {
  const casesPage = read("services", "autotest", "ui", "src", "views", "Cases.vue");
  assert.match(casesPage, /unattributedCases\(cases\.value\)/);
  assert.match(casesPage, /data-cases-unattributed/);
  assert.match(casesPage, /executions\?verdict=unattributed/);
  // Rows show the newest result (and its verdict when there is one), reading
  // the fields the list read already returns — no extra request per row.
  assert.match(casesPage, /\{ key: 'last', label: '最近一次', width: '132px' \}/);
  assert.match(casesPage, /#cell-last="\{ row \}"/);
  assert.match(casesPage, /data-case-last/);
  assert.match(casesPage, /:class="resultClass\(row\.last_result\)"/);
  assert.match(casesPage, /data-case-last-verdict/);
  assert.match(casesPage, /styleOf\(FAILURE_VERDICT, kind\)/);
  assert.match(casesPage, /最近一次执行：\$\{row\.last_result\}/);
  // Both list reads hand the last run to the page.
  for (const parts of [
    ["crates", "autotest-core", "src", "api", "cases.rs"],
    ["crates", "host-core", "src", "autotest", "cases.rs"],
  ]) {
    const source = read(...parts);
    const name = parts.join("/");
    assert.match(source, /autotest_db::case_last_run::by_case\(&conn\)/, name);
    assert.match(source, /"last_result"\.to_string\(\)/, name);
    assert.match(source, /"last_verdict_kind"\.to_string\(\)/, name);
  }
});
