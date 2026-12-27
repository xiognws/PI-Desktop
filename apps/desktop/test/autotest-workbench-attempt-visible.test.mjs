/**
 * The retry ledger is visible (attempt 1/2 on list + detail).
 *
 * `workflow::retry` stamps `execution_cases.attempt` and the JUnit export printed
 * it, but the workbench showed retried runs as identical twin rows. The reads
 * live in two places (engine route + host read), so both must attach the same
 * helper or the desktop and the engine-served page disagree.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(repo, ...parts), "utf8");

test("both read paths attach the attempt helper", () => {
  const engine = read("crates", "autotest-core", "src", "api", "executions.rs");
  const engineDetail = read("crates", "autotest-core", "src", "exec", "mod.rs");
  const host = read("crates", "host-core", "src", "autotest", "executions.rs");
  for (const [name, source] of [
    ["engine list", engine],
    ["engine detail", engineDetail],
    ["host list", host],
    ["host detail", host],
  ]) {
    assert.match(source, /autotest_db::attempts::attach\(/, `${name} does not attach attempt`);
  }
  const helper = read("crates", "autotest-db", "src", "attempts.rs");
  assert.match(helper, /attempts_by_execution/);
  assert.match(helper, /"attempt"/, "the JSON field name is the contract");
});

test("the workbench shows which attempt a run was, but only when it is a retry", () => {
  const list = read("services", "autotest", "ui", "src", "views", "Executions.vue");
  const detail = read("services", "autotest", "ui", "src", "views", "ExecutionDetail.vue");
  assert.match(list, /\(row\.attempt \?\? 1\) > 1/, "plain runs must not be labelled 第 1 次");
  assert.match(list, /第 \{\{ row\.attempt \}\} 次/);
  assert.match(detail, /v-if="attempt > 1"/);
  assert.match(detail, /第 \{\{ attempt \}\} 次尝试/);
});
