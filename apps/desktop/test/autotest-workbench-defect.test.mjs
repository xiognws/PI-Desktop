/**
 * From a triage decision to a ticket: "产品缺陷" is an answer, not an artifact.
 *
 * The detail page offers 记为缺陷单 exactly when the failure was filed as a
 * product bug and no ticket exists yet; the route refuses every other kind
 * instead of guessing, and answers a second call with the same ticket. The bug
 * it creates has no workflow run behind it (`run_id = execution:<id>`), so the
 * defects page has to keep showing it — that visibility branch is the part that
 * would silently hide the ticket if it regressed.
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
const detailPage = read("services", "autotest", "ui", "src", "views", "ExecutionDetail.vue");
const verdictApi = read("crates", "autotest-core", "src", "api", "verdicts.rs");
const apiMod = read("crates", "autotest-core", "src", "api", "mod.rs");
const bugs = read("crates", "autotest-core", "src", "workflow", "bugs.rs");

test("a ticket exists for a product bug verdict, and only once", () => {
  assert.equal(rules.canFileDefect({ kind: "product_bug" }), true);
  // Already filed: the button must not promise a second ticket.
  assert.equal(rules.canFileDefect({ kind: "product_bug", defect_id: "bug-7" }), false);
  assert.equal(rules.defectIdOf({ kind: "product_bug", defect_id: "bug-7" }), "bug-7");
  assert.equal(rules.defectIdOf({ kind: "product_bug" }), "");
  assert.equal(rules.defectIdOf(null), "");
  // The other three answers are not defects at all.
  for (const kind of ["automation_bug", "environment", "not_a_defect", ""]) {
    assert.equal(rules.canFileDefect({ kind }), false, kind);
  }
  assert.equal(rules.canFileDefect(null), false);
});

test("the detail page files the ticket through the engine route and links it", () => {
  assert.match(detailPage, /\/executions\/\$\{executionId\.value\}\/defect`/);
  assert.match(detailPage, /fileDefect[\s\S]{0,400}method: 'POST'/);
  assert.match(detailPage, /记为缺陷单/);
  assert.match(detailPage, /data-defect-link/);
  assert.match(detailPage, /\/project\/\$\{projectId\}\/bugs`/, "the ticket links to the defects page");
  assert.match(detailPage, /defect_id: bugId/, "the filed ticket id is kept on the verdict");
});

test("the engine refuses anything but a product-bug verdict", () => {
  assert.match(apiMod, /\/api\/projects\/:project_id\/executions\/:execution_id\/defect/);
  assert.match(apiMod, /post\(verdicts::file_defect\)/);
  assert.match(verdictApi, /get\("kind"\)\.and_then\(Value::as_str\) != Some\("product_bug"\)/);
  // Second call answers with the ticket it already filed.
  assert.match(verdictApi, /"created": false/);
  assert.match(verdictApi, /link_defect\(&conn, execution_key, &bug_id\)/);
});

test("a ticket filed from an execution still belongs to the project's defects", () => {
  assert.match(bugs, /pub const EXECUTION_RUN_PREFIX: &str = "execution:"/);
  assert.match(bugs, /o\.run_id LIKE 'execution:%'/, "the visibility gate knows execution tickets");
  assert.match(bugs, /pub fn bug_from_execution\(/);
  // The run-derived gate is still there: a foreign project's run stays out.
  assert.match(bugs, /EXISTS \(SELECT 1 FROM workflow_runs r \\\s+WHERE r\.id = o\.run_id AND r\.project_id = \?\)/);
});
