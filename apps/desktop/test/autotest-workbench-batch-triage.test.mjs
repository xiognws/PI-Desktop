/**
 * Batch triage on the executions list: a regression run hands back a dozen reds,
 * and filing them one by one is the tedium the batch bar exists to remove.
 *
 * The rule that matters: triage answers "why is it red", so only failed
 * executions are candidates even when a green row is ticked; with no failed row
 * selected the action says why it is unavailable instead of firing PUTs at
 * greens. The browser walkthrough (`batch_triage_records_many_failures`) proves
 * the round trip against the engine.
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
const executionsPage = read("services", "autotest", "ui", "src", "views", "Executions.vue");

test("a batch triage result says how many landed and how many did not", () => {
  const all = rules.batchTriageSummary(4, 0, "环境问题");
  assert.equal(all.ok, true);
  assert.match(all.text, /4 条/, all.text);
  assert.match(all.text, /环境问题/, "the chosen answer is named back");

  const partial = rules.batchTriageSummary(4, 1, "环境问题");
  assert.equal(partial.ok, false, "a partial batch is not reported as a clean success");
  assert.match(partial.text, /3 条/, partial.text);
  assert.match(partial.text, /1 条/, partial.text);

  const none = rules.batchTriageSummary(2, 2, "环境问题");
  assert.equal(none.ok, false);
  assert.match(none.text, /2 条/, none.text);
});

test("the batch bar offers triage for the failed rows only", () => {
  assert.match(executionsPage, /const triageCandidates = computed\(/);
  assert.match(
    executionsPage,
    /selectedIds\.value\.includes\(e\.id\) && isFailureStatus\(e\.status\)/,
    "greens never become triage candidates",
  );
  assert.match(executionsPage, /没有失败的/, "the disabled button explains itself");
  assert.match(executionsPage, /@click="triageSelected"/);
  assert.match(executionsPage, /name="batch-verdict"/, "one radio group for the four answers");
  assert.match(executionsPage, /Object\.keys\(FAILURE_VERDICT\)/, "options come from the dictionary");
  assert.match(executionsPage, /data-batch-triage/);
  // Clearing the selection closes the form, so a stale one cannot be submitted.
  assert.match(executionsPage, /watch\(selectedIds, \(ids\) => \{\s*if \(!ids\.length\) triageOpen\.value = false/);
});

test("each picked failure is written through the same per-execution route", () => {
  assert.match(
    executionsPage,
    /triageSelected[\s\S]{0,900}\/executions\/\$\{row\.id\}\/verdict`[\s\S]{0,300}method: 'PUT'/,
  );
  assert.match(executionsPage, /batchTriageSummary\(picked\.length, failed, word\)/);
  assert.match(executionsPage, /await loadExecutions\(true\)/, "the list is reloaded from the server, not patched locally");
});
