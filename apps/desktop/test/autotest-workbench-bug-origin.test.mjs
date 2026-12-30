/**
 * A defect filed from one failed execution has no workflow run behind it. The
 * defects page must link it back to that execution's event stream instead of
 * sending the user to `/runs?run=execution:13`, which does not exist.
 *
 * The host and the engine must agree on which tickets belong to a project:
 * both gates need the `execution:` branch, or a ticket visible in the
 * engine-served page disappears in the desktop shell. Source assertions below
 * pin that symmetry; host-core unit tests exercise the SQL.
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

const rules = await import(pathToFileURL(join(uiRoot, "lib", "bugOrigin.ts")).href);
const defectsPage = read("services", "autotest", "ui", "src", "views", "Defects.vue");
const engineBugs = read("crates", "autotest-core", "src", "workflow", "bugs.rs");
const hostBugs = read("crates", "host-core", "src", "autotest", "bugs.rs");

test("only an execution-origin ticket yields an execution id", () => {
  assert.equal(rules.executionIdOfBug({ run_id: "execution:42", repro: "42" }), 42);
  assert.equal(rules.isExecutionBug({ run_id: "execution:42" }), true);
  assert.equal(
    rules.executionIdOfBug({ run_id: "wf_1", last_run_id: "execution:13", repro: "13" }),
    13,
    "a merged ticket follows the latest execution",
  );
  assert.equal(
    rules.executionIdOfBug({ run_id: "execution:bad", repro: "5" }),
    5,
    "a malformed prefixed id falls back to the recorded repro",
  );
  // A run-derived ticket keeps its numeric repro; that number is not an
  // execution id and must never become a link to somebody else's run.
  assert.equal(rules.executionIdOfBug({ run_id: "wf_1", last_run_id: "wf_1", repro: "13" }), 0);
  assert.equal(rules.isExecutionBug({ run_id: "wf_1", repro: "13" }), false);
  assert.equal(rules.executionIdOfBug(null), 0);
  assert.equal(rules.executionIdOfBug({}), 0);
});

test("the defects page links the ticket back to the execution", () => {
  assert.match(defectsPage, /import \{ executionIdOfBug, isExecutionBug \} from '@\/lib\/bugOrigin'/);
  assert.match(defectsPage, /data-bug-execution-link/);
  assert.match(
    defectsPage,
    /:to="`\/project\/\$\{projectId\}\/executions\/\$\{executionIdOfBug\(row\)\}`"/,
  );
  assert.match(defectsPage, /执行 #\{\{ executionIdOfBug\(row\) \}\} →/);
  // Run-derived tickets keep their old jump; the two branches are exclusive.
  assert.match(defectsPage, /v-else-if="row\.last_run_id"/);
  assert.match(defectsPage, /@click="jumpToRun\(row\.last_run_id\)"/);
  // The expanded repro line is a link too, for the same ticket.
  assert.match(defectsPage, />\{\{ reproText\(row\.repro\) \}\}<\/router-link>/);
});

test("engine and host apply the same project gate to execution tickets", () => {
  for (const [name, source] of [
    ["engine", engineBugs],
    ["host", hostBugs],
  ]) {
    assert.match(source, /o\.run_id LIKE 'execution:%'/, `${name} gate knows execution tickets`);
    assert.match(
      source,
      /SELECT 1 FROM workflow_runs r \\\s+WHERE r\.id = o\.run_id AND r\.project_id = \?/,
      `${name} keeps the run-derived gate`,
    );
  }
});
