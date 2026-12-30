/**
 * The single-case retry budget (「失败重试」 on the cases page).
 *
 * A plan could already retry a failing script (`plan.max_attempts`); a case run
 * could not. Now both go through the same rule, so the UI budget has to be
 * clamped the same way everywhere and the run call has to carry it on both
 * channels (host IPC and the engine route).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const uiRoot = join(repo, "services", "autotest", "ui", "src");
const budget = await import(pathToFileURL(join(uiRoot, "lib", "retryBudget.ts")).href);
const rules = await import(pathToFileURL(join(uiRoot, "lib", "rerunRules.ts")).href);

test("the budget is clamped to 1..3 whatever is stored", () => {
  assert.equal(budget.clampRetryBudget("2"), 2);
  assert.equal(budget.clampRetryBudget(3), 3);
  assert.equal(budget.clampRetryBudget(9), budget.RETRY_BUDGET_MAX);
  assert.equal(budget.clampRetryBudget(0), 1);
  assert.equal(budget.clampRetryBudget(-4), 1);
  assert.equal(budget.clampRetryBudget("abc"), 1);
  assert.equal(budget.clampRetryBudget(null), 1);
  assert.equal(budget.clampRetryBudget(undefined), 1);
});

test("no retry note when the first attempt was enough", () => {
  assert.equal(budget.retryNote(1), "");
  assert.equal(budget.retryNote(undefined), "");
  assert.match(budget.retryNote(2), /第 2 次/);
});

test("a run result reports how many attempts it burned", () => {
  assert.equal(rules.attemptsUsedOf({ runs: [{ attempts_used: 2 }] }), 2);
  assert.equal(rules.attemptsUsedOf({ runs: [{ attempt: 3 }] }), 3);
  assert.equal(rules.attemptsUsedOf({ runs: [{ execution_id: 1 }] }), 1);
  assert.equal(rules.attemptsUsedOf({}), 1);
  assert.equal(rules.attemptsUsedOf(null), 1);
  // Two scripts: the larger attempt wins, same rule as the executions list.
  assert.equal(rules.attemptsUsedOf({ runs: [{ attempts_used: 1 }, { attempts_used: 2 }] }), 2);
});

test("the budget travels on both channels and the engine reads it", () => {
  const rerun = readFileSync(join(uiRoot, "lib", "rerun.ts"), "utf8");
  assert.match(rerun, /maxAttempts/, "the host write must carry maxAttempts");
  assert.match(rerun, /\?max_attempts=/, "the engine route fallback must carry max_attempts");

  const rpc = readFileSync(join(repo, "crates", "host-core", "src", "rpc", "autotest_rpc.rs"), "utf8");
  assert.match(rpc, /let max_attempts = params[\s\S]{0,80}\.get\("maxAttempts"\)/);

  const engine = readFileSync(
    join(repo, "crates", "autotest-core", "src", "api", "executions.rs"),
    "utf8",
  );
  assert.match(engine, /\.get\("max_attempts"\)[\s\S]{0,200}MAX_ATTEMPTS_CEILING/);

  const helper = readFileSync(join(repo, "crates", "autotest-db", "src", "attempts.rs"), "utf8");
  assert.match(helper, /pub fn should_retry/);
  assert.match(helper, /pub const MAX_ATTEMPTS_CEILING/);

  const page = readFileSync(join(uiRoot, "views", "Cases.vue"), "utf8");
  assert.match(page, /aria-label="运行用例的失败重试次数"/);
  assert.match(page, /runCaseRequest\(projectId, id, \{ maxAttempts: retryBudget\.value \}\)/);
});
