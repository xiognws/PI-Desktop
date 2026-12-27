/**
 * The flaky list has to point at real evidence.
 *
 * The report says "this case flaked"; the reader then wants the execution that
 * shows it. These rules decide where a badge goes and what it says — they are
 * pure so the page does not have to re-derive them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const uiRoot = join(repo, "services", "autotest", "ui", "src");
const evidence = await import(pathToFileURL(join(uiRoot, "lib", "flakyEvidence.ts")).href);

test("an execution link lands on the execution detail route", () => {
  assert.equal(evidence.executionHref("proj_1", 12), "/project/proj_1/executions/12");
  assert.equal(evidence.executionHref("proj_1", "7"), "/project/proj_1/executions/7");
  // A project id with a character that needs escaping stays a valid path segment.
  assert.equal(evidence.executionHref("a b", 3), "/project/a%20b/executions/3");
});

test("the quick link goes to the newest red run, not the newest run", () => {
  const runs = [
    { execution_id: 1, verdict: "pass", result: "通过" },
    { execution_id: 2, verdict: "fail", result: "失败" },
    { execution_id: 3, verdict: "pass", result: "通过" },
  ];
  assert.equal(evidence.lastFailedRun(runs)?.execution_id, 2);
  assert.equal(
    evidence.lastFailedRun([
      { execution_id: 4, verdict: "fail" },
      { execution_id: 5, verdict: "fail" },
    ])?.execution_id,
    5,
    "several failures: the latest one",
  );
  assert.equal(evidence.lastFailedRun([{ execution_id: 1, verdict: "pass" }]), null);
  assert.equal(evidence.lastFailedRun([]), null);
  assert.equal(evidence.lastFailedRun(null), null);
});

test("badge tone and text follow the verdict, and retries say so", () => {
  assert.equal(evidence.verdictTone("fail"), "danger");
  assert.equal(evidence.verdictTone("pass"), "success");
  assert.equal(evidence.verdictTone("skip"), "neutral");
  assert.equal(evidence.verdictTone(undefined), "neutral");
  assert.equal(evidence.runBadgeText({ execution_id: 9, result: "失败", verdict: "fail" }), "#9 · 失败");
  assert.equal(
    evidence.runBadgeText({ execution_id: 9, result: "失败", verdict: "fail", attempt: 2 }),
    "#9 · 失败（第 2 次尝试）",
  );
});

test("a case is named by its title, falling back to the id", () => {
  assert.equal(evidence.caseLabel({ case_id: "case_1", case_title: "掉线后重连失败" }), "掉线后重连失败");
  assert.equal(evidence.caseLabel({ case_id: "case_1", case_title: "  " }), "case_1");
  assert.equal(evidence.caseLabel({ case_id: "case_1" }), "case_1");
});

test("the plans page jumps to executions and the report carries the title", () => {
  const plans = readFileSync(join(uiRoot, "views", "Plans.vue"), "utf8");
  assert.match(plans, /from '@\/lib\/flakyEvidence'/);
  assert.match(plans, /<RouterLink[\s\S]{0,400}:to="executionHref\(projectId, run\.execution_id\)"/);
  assert.match(plans, /最近失败 #/, "the card offers a direct jump to the red run");

  const flaky = readFileSync(
    join(repo, "crates", "autotest-core", "src", "workflow", "flaky.rs"),
    "utf8",
  );
  assert.match(flaky, /"case_title": titles/);
});

test("a flaky card says what the last failure was filed as", () => {
  // The report carries the triage kind per run and for the entry's last failure.
  assert.equal(
    evidence.lastFailureVerdict({ last_failure_verdict: "environment" }),
    "environment",
  );
  assert.equal(evidence.lastFailureVerdict({ last_failure_verdict: null }), "");
  assert.equal(evidence.lastFailureVerdict({}), "", "an older report has no field at all");
  assert.equal(evidence.failureVerdictOf({ execution_id: 3, failure_verdict: "product_bug" }), "product_bug");
  assert.equal(evidence.failureVerdictOf({ execution_id: 3 }), "");

  const flaky = readFileSync(
    join(repo, "crates", "autotest-core", "src", "workflow", "flaky.rs"),
    "utf8",
  );
  assert.match(flaky, /"failure_verdict": kind_of\(run\.execution_id\)/);
  assert.match(flaky, /"last_failure_verdict": last_failure_verdict/);

  const plans = readFileSync(join(uiRoot, "views", "Plans.vue"), "utf8");
  assert.match(plans, /lastFailureVerdict/);
  assert.match(plans, /FAILURE_VERDICT/, "the card labels the kind with the shared dictionary");
  assert.match(plans, /attribution\(item\)/, "the card renders the attribution badge");
});

test("a flaky card's case name opens that case's drawer", () => {
  assert.equal(evidence.caseHref("proj_1", "case_a"), "/project/proj_1/cases?case=case_a");
  assert.equal(evidence.caseHref("a b", "case/1"), "/project/a%20b/cases?case=case%2F1");
  const plans = readFileSync(join(uiRoot, "views", "Plans.vue"), "utf8");
  assert.match(plans, /:to="caseHref\(projectId, item\.case_id\)"/);
  assert.match(plans, /data-flaky-case-link/);
  assert.match(plans, /打开用例 \$\{item\.case_id\} 的详情/);
  assert.match(plans, /caseLabel\(item\)/);
});

test("a card says how many of its reds triage explained away", () => {
  assert.equal(evidence.dismissedFailures({ dismissed_failures: 2 }), 2);
  assert.equal(evidence.dismissedFailures({ dismissed_failures: 0 }), 0);
  assert.equal(evidence.dismissedFailures({}), 0, "an older report has no field at all");
  assert.equal(evidence.dismissedFailures(null), 0);
  assert.equal(evidence.dismissedFailures({ dismissed_failures: -1 }), 0);

  const flaky = readFileSync(
    join(repo, "crates", "autotest-core", "src", "workflow", "flaky.rs"),
    "utf8",
  );
  assert.match(flaky, /"dismissed_failures": dismissed_failures/);
  assert.match(flaky, /pub const DISMISSIVE_KINDS/);
  assert.match(flaky, /pub fn dismissed\(/);

  const routes = readFileSync(
    join(repo, "crates", "autotest-core", "src", "workflow", "routes_flaky.rs"),
    "utf8",
  );
  assert.match(routes, /"dismissive_kinds": flaky::DISMISSIVE_KINDS/);

  const plans = readFileSync(join(uiRoot, "views", "Plans.vue"), "utf8");
  assert.match(plans, /dismissedFailures\(item\)/, "the card spells out the uncounted reds");
  assert.match(plans, /rules\.value\.dismissive_kinds/, "the rule sentence names what the server excuses");
  assert.match(plans, /次已归因，未计入/);
});
