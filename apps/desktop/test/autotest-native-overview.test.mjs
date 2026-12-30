/**
 * The AutoTest pipeline overview is a client page, drawn with the window's own
 * primitives, over the engine's own JSON.
 *
 * Three things can rot without anything throwing, and each is pinned here:
 *
 * 1. the route decision. The page replaces a `WebContentsView`, which paints
 *    above renderer content — so "native page on screen" and "workbench
 *    attached" must never both be true. The pure decision is asserted directly,
 *    and the shell is asserted to be wired to it rather than to its own copy.
 * 2. the engine mapping. A stage that never ran must not read as done, and a
 *    failing execution must not read green.
 * 3. the design system. A second set of hand-rolled buttons, badges or selects
 *    is exactly what this page exists to remove.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
register(pathToFileURL(join(here, "helpers", "ts-import-hooks.mjs")));

const load = (relative) => import(pathToFileURL(join(root, ...relative.split("/"))).href);

const { NATIVE_AUTOTEST_VIEWS, isNativeAutotestView, shouldAttachWorkbench } = await load(
  "apps/desktop/src/features/surfaces/autotest/native/native-views.ts",
);
const overview = await load(
  "apps/desktop/src/features/surfaces/autotest/native/pipeline-overview.ts",
);
const { AUTOTEST_OVERVIEW_VIEW, AUTOTEST_PIPELINE } = await load(
  "apps/desktop/src/features/surfaces/autotest/pipeline.ts",
);
const { en } = await load("packages/i18n/src/locales/en/index.ts");

const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
const page = read("apps", "desktop", "src", "features", "surfaces", "autotest", "native", "PipelineOverviewPage.tsx");
const hook = read(
  "apps",
  "desktop",
  "src",
  "features",
  "surfaces",
  "autotest",
  "native",
  "use-pipeline-overview.ts",
);
const shell = read("apps", "desktop", "src", "features", "surfaces", "autotest", "AutoTestSurfaceShell.tsx");

/** `a.b.c` looked up in the English catalog. */
function catalogValue(key) {
  return key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), en);
}

/* ---------------------------------------------------------- route decision */

test("a native view detaches the workbench instead of stacking on it", () => {
  assert.equal(isNativeAutotestView(AUTOTEST_OVERVIEW_VIEW), true);
  // The mixed period: every other view is still the Vue workbench.
  for (const stage of AUTOTEST_PIPELINE) {
    assert.equal(isNativeAutotestView(stage.path), false, stage.path);
  }
  assert.equal(isNativeAutotestView(""), false);

  const base = { active: true, overlaysOpen: false, view: AUTOTEST_OVERVIEW_VIEW };
  assert.equal(shouldAttachWorkbench(base), false, "a native route must not attach the view");
  assert.equal(shouldAttachWorkbench({ ...base, view: "cases" }), true);
  assert.equal(shouldAttachWorkbench({ ...base, view: "" }), true);
  // The older reasons still win: hidden surface, covered surface.
  assert.equal(shouldAttachWorkbench({ ...base, view: "cases", overlaysOpen: true }), false);
  assert.equal(shouldAttachWorkbench({ ...base, view: "cases", active: false }), false);
  assert.equal(NATIVE_AUTOTEST_VIEWS.has(AUTOTEST_OVERVIEW_VIEW), true);
});

test("the shell asks the one decision and renders the page for a native route", () => {
  assert.match(shell, /const visible = shouldAttachWorkbench\(\{ active, overlaysOpen, view \}\)/);
  assert.match(shell, /const native = isNativeAutotestView\(view\)/);
  // More than one native page shares the pane now, so the shell picks between
  // them by route; the overview is what every other native route renders.
  assert.match(shell, /native \? \(\s*\n\s*view === /);
  assert.match(shell, /<PipelineOverviewPage/);
  // Detaching is what keeps the two layers apart; a branch that skips it shows
  // the Vue page over the React one.
  assert.match(shell, /if \(!visible\) \{\s*void api\.autotestWorkbenchDetach\(\)/);
  // Navigating to a natively drawn view must not load it in the workbench.
  assert.match(shell, /if \(isNativeAutotestView\(next\.view\)\) \{\s*setRoute\(/);
});

/* ------------------------------------------------------------ design system */

test("the page is built from the shared primitives, not its own controls", () => {
  assert.match(
    page,
    /import \{ Button, Badge, Panel, Select, TooltipButton \} from "\.\.\/\.\.\/\.\.\/\.\.\/components\/ui"/,
  );
  for (const primitive of ["<Button", "<Badge", "<Panel", "<Select", "<TooltipButton"]) {
    assert.ok(page.includes(primitive), `expected the page to use ${primitive}`);
  }
  // The forbidden shapes: a second button, a second field, a second badge.
  assert.doesNotMatch(page, /<button\b/);
  assert.doesNotMatch(page, /<input\b/);
  assert.doesNotMatch(page, /<select\b/);
  assert.doesNotMatch(page, /<textarea\b/);
  assert.doesNotMatch(page, /className=\{?"(btn|btn-primary|btn-secondary|badge|badge-\w+)"/);
  assert.doesNotMatch(page, /"settings-segment"/);
});

test("the page carries no copy of its own and no escape hatches", () => {
  // Every user-visible string comes from the catalog: a CJK literal in the TSX
  // would be one language shipping inside the component.
  assert.doesNotMatch(page, /[\u3000-\u9fff]/);
  assert.doesNotMatch(page, /[\uac00-\ud7af]/);
  for (const source of [page, hook]) {
    assert.doesNotMatch(source, /\bany\b/);
    assert.doesNotMatch(source, /@ts-ignore|@ts-expect-error/);
  }
  // The evidence lines are data, so their keys are not literals in the page —
  // each one still has to exist.
  for (const key of [
    ...Object.values(overview.STEP_LABEL_KEYS),
    ...Object.values(overview.STEP_HINT_KEYS),
    "autotest.overview.evidence.noRequirements",
    "autotest.overview.evidence.requirementsMissing",
    "autotest.overview.evidence.requirementsIngested",
    "autotest.overview.evidence.cases",
    "autotest.overview.evidence.scripts",
    "autotest.overview.evidence.execution",
    "autotest.overview.evidence.notRun",
    "autotest.overview.evidence.stageOk",
    "autotest.overview.evidence.stageSummary",
  ]) {
    assert.equal(typeof catalogValue(key), "string", `missing catalog key ${key}`);
  }
});

/* -------------------------------------------------------------- empty state */

test("a project with nothing in it reads as waiting, not as done", () => {
  const rows = overview.buildPipelineRows(overview.EMPTY_INPUT);
  assert.equal(rows.length, AUTOTEST_PIPELINE.length);
  assert.deepEqual(
    rows.map((row) => row.path),
    AUTOTEST_PIPELINE.map((stage) => stage.path),
  );
  assert.deepEqual(
    rows.map((row) => row.step),
    ["01", "02", "03", "04", "05", "06", "07"],
  );
  assert.deepEqual(rows.map((row) => row.state), Array(7).fill("waiting"));
  assert.deepEqual(overview.pipelineProgress(rows), { done: 0, total: 7 });
  assert.equal(rows[0].evidence.key, "autotest.overview.evidence.noRequirements");
  assert.equal(rows[1].evidence.key, "autotest.overview.evidence.notRun");
  assert.equal(rows[6].evidence.key, "autotest.overview.evidence.notRun");
  assert.deepEqual(rows.map((row) => row.failures.length), Array(7).fill(0));
});

test("the page says so, in the catalog's words", () => {
  assert.match(page, /\{t\("autotest\.overview\.noProject"\)\}/);
  assert.match(page, /\{t\("autotest\.overview\.recent\.empty"\)\}/);
  assert.match(page, /const evidence = t\(row\.evidence\.key, row\.evidence\.params\)/);
  assert.match(page, /\{t\("autotest\.overview\.loading"\)\}/);
  // A failed read is visible and retryable, never an empty page.
  assert.match(page, /role="alert"/);
  assert.match(page, /\{t\("autotest\.overview\.retry"\)\}/);
});

/* --------------------------------------------------------- engine contract */

test("the payload shapes are the ones the engine answers with", () => {
  assert.deepEqual(
    overview.parseRequirements({ requirements: [{ id: "r1", filename: "spec.md" }] }),
    ["spec.md"],
  );
  // The knowledge route wraps its answer in the workflow envelope.
  assert.deepEqual(
    overview.parseDocuments({
      ok: true,
      data: { documents: [{ filename: "spec.md", chunk_count: 12 }], total: 1 },
    }),
    [{ filename: "spec.md", chunkCount: 12 }],
  );
  assert.equal(overview.parseCaseCount({ cases: [{}, {}], total: 2 }), 2);
  assert.equal(overview.parseScriptCount({ scripts: [{}], total: 1 }), 1);
  assert.deepEqual(
    overview.parseRuns({
      ok: true,
      data: { runs: [{ id: "run_1", requirement_ref: "spec.md", stage: "designed", status: "running", updated_at: "2026-01-02T03:04:05" }] },
    }),
    [{ id: "run_1", requirementRef: "spec.md", stage: "designed", status: "running", updatedAt: "2026-01-02T03:04:05" }],
  );
  const status = overview.parseRunStatus({
    ok: true,
    summary: "阶段 executed / 状态 running / 步骤 3 条",
    data: {
      run_id: "run_1",
      stage: "executed",
      status: "running",
      steps: [{ seq: 1, tool: "autotest_prd_parse", stage: "parse", status: "ok", summary: "8 个功能点" }],
      pending: [],
      execution: { total: 10, pass: 7, skip: 1, fail: 2, scripts: 10, asserted_cases: 9, skeleton_cases: 1 },
      failures: [{ script_name: "test_a.py", status: "failed", failure: "assert 1 == 2" }],
      bugs: 2,
    },
  });
  assert.equal(status.stage, "executed");
  assert.equal(status.execution.fail, 2);
  assert.equal(status.execution.skeleton, 1);
  assert.equal(status.steps[0].tool, "autotest_prd_parse");
  assert.equal(status.failures[0].script, "test_a.py");
  assert.equal(status.bugs, 2);
});

test("a shape this build does not know about degrades instead of throwing", () => {
  for (const payload of [null, undefined, 42, "text", [], { data: null }, { requirements: "no" }]) {
    assert.deepEqual(overview.parseRequirements(payload), []);
    assert.deepEqual(overview.parseDocuments(payload), []);
    assert.deepEqual(overview.parseRuns(payload), []);
    assert.equal(overview.parseCaseCount(payload), 0);
    assert.equal(overview.parseScriptCount(payload), 0);
    assert.equal(overview.parseRunStatus(payload), null);
  }
});

test("stage state follows the run's ledger, newest entry first", () => {
  const input = {
    requirements: ["spec.md"],
    documents: [{ filename: "spec.md", chunkCount: 30 }],
    caseCount: 4,
    scriptCount: 3,
    runs: [],
    status: {
      runId: "run_1",
      stage: "executed",
      status: "running",
      steps: [
        { tool: "autotest_prd_parse", status: "ok", summary: "8 个功能点" },
        // A retry that failed does not hide the earlier success of another
        // stage, and the newest entry for this tool is the one that counts.
        { tool: "autotest_case_design", status: "failed", summary: "" },
        { tool: "autotest_case_design", status: "ok", summary: "12 条用例" },
      ],
      execution: { total: 6, pass: 6, skip: 0, fail: 0, scripts: 6, skeleton: 0 },
      failures: [],
      bugs: 0,
    },
  };
  const rows = overview.buildPipelineRows(input);
  const byPath = Object.fromEntries(rows.map((row) => [row.path, row]));
  assert.equal(byPath.requirements.state, "done");
  assert.equal(byPath.knowledge.state, "done");
  assert.equal(byPath.cases.state, "done");
  assert.equal(byPath.approvals.state, "waiting");
  assert.equal(byPath.scripts.state, "done", "three scripts on disk are artefacts");
  assert.equal(byPath.executions.state, "done");
  assert.equal(byPath.reports.state, "waiting");
  assert.deepEqual(overview.pipelineProgress(rows), { done: 5, total: 7 });
  assert.equal(byPath.cases.evidence.params.count, 4);
});

test("a failing execution is a failed stage, with the scripts that failed", () => {
  const rows = overview.buildPipelineRows({
    ...overview.EMPTY_INPUT,
    status: {
      runId: "run_1",
      stage: "executed",
      status: "running",
      steps: [{ tool: "autotest_run_result", status: "ok", summary: "" }],
      execution: { total: 4, pass: 2, skip: 0, fail: 2, scripts: 4, skeleton: 0 },
      failures: [
        { script: "test_a.py", failure: "boom" },
        { script: "test_b.py", failure: "bang" },
        { script: "test_c.py", failure: "crash" },
        { script: "test_d.py", failure: "ignored" },
      ],
      bugs: 0,
    },
  });
  const execute = rows.find((row) => row.path === "executions");
  assert.equal(execute.state, "failed");
  assert.equal(execute.evidence.params.fail, 2);
  // Three lines is the ceiling: the row is a row, not a report.
  assert.deepEqual(
    execute.failures.map((failure) => failure.script),
    ["test_a.py", "test_b.py", "test_c.py"],
  );
});

test("the run's own status is the one the page prints", () => {
  const phrase = (stage, status) =>
    overview.runStatusPhrase({ runId: "r", stage, status, steps: [], execution: {}, failures: [], bugs: 0 });
  // Executed but not yet reported is a resting state of its own.
  assert.deepEqual(phrase("executed", "running"), {
    kind: "key",
    key: "autotest.overview.run.awaitingReport",
  });
  assert.deepEqual(phrase("designed", "done"), { kind: "key", key: "autotest.overview.run.done" });
  assert.deepEqual(phrase("designed", "running"), { kind: "key", key: "autotest.overview.run.running" });
  assert.deepEqual(phrase("designed", "blocked"), { kind: "raw", text: "blocked" });
  assert.equal(overview.runStatusPhrase(null), null);
  // Two timestamp shapes are written by the engine; both trim the same way.
  assert.equal(overview.runTimestamp("2026-01-02T03:04:05"), "2026-01-02 03:04");
  assert.equal(overview.runTimestamp("2026-01-02 03:04:05"), "2026-01-02 03:04");
  assert.equal(overview.runTimestamp(""), "");
});

test("every overview list is a host read and only the run status still goes to the engine", () => {
  // The lists moved to host-core one by one (ADR 0413 step B); the knowledge
  // list rides the host knowledge RPC, the other four ride `autotestCall`.
  assert.ok(hook.includes("autotestCall("), "the hook uses the autotest host channel");
  for (const method of ["requirements.list", "cases.list", "scripts.list", "runs.list"]) {
    assert.ok(
      hook.includes("${HOST_PREFIX}" + method),
      `${method} is read over autotestCall`,
    );
  }
  // The knowledge document list belongs to the knowledge surface, which this
  // build does not carry, so the hook reports it as empty instead of calling it.
  // No list is fetched through the loopback proxy any more...
  for (const path of ["/requirements`", "/knowledge/documents`", "/cases`", "/scripts`", "runs?limit"]) {
    assert.ok(!hook.includes(path), `${path} is not fetched from the engine`);
  }
  // ...and the selected run's status is a host read too: no loopback helper is
  // left in the hook at all.
  assert.ok(hook.includes("${HOST_PREFIX}runs.status"), "the run status is read over autotestCall");
  for (const dead of ["readJson(", "projectBase(", "autotestWorkbenchFetch", "127.0.0.1"]) {
    assert.ok(!hook.includes(dead), `${dead} is gone from the hook`);
  }
});
