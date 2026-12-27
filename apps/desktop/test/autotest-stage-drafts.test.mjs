import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const uiRoot = join(root, "services", "autotest", "ui", "src");
const draftsLib = await import(pathToFileURL(join(uiRoot, "lib", "stageDrafts.ts")).href);
const { mergeDrafts, sameDraft } = draftsLib;

const stagesPage = read("services", "autotest", "ui", "src", "views", "Stages.vue");

const draft = (over = {}) => ({
  kind: "builtin",
  target: "",
  tool: "",
  timeout_s: 120,
  manualText: "",
  ...over,
});

test("an untouched row takes the value the server just returned", () => {
  const old = { assert: draft({ kind: "http", target: "http://127.0.0.1:9100/x" }) };
  const baseline = { assert: draft({ kind: "http", target: "http://127.0.0.1:9100/x" }) };
  const fresh = { assert: draft({ kind: "builtin" }) };
  const merged = mergeDrafts(old, baseline, fresh);
  assert.deepEqual(merged.assert, fresh.assert);
});

test("a row the user edited during the reload keeps what they typed", () => {
  const old = { assert: draft({ kind: "builtin" }) };
  const baseline = { assert: draft({ kind: "http", target: "http://127.0.0.1:9100/x" }) };
  const fresh = { assert: draft({ kind: "http", target: "http://127.0.0.1:9100/x" }) };
  const merged = mergeDrafts(old, baseline, fresh);
  assert.equal(merged.assert.kind, "builtin");
  assert.equal(sameDraft(merged.assert, old.assert), true);
});

test("stages the server dropped disappear, stages without a baseline load fresh", () => {
  const fresh = {
    assert: draft({ kind: "builtin" }),
    report: draft({ kind: "command", target: "python run.py" }),
  };
  const merged = mergeDrafts({ gone: draft() }, {}, fresh);
  assert.deepEqual(Object.keys(merged).sort(), ["assert", "report"]);
  assert.deepEqual(merged.report, fresh.report);
});

test("every field takes part in the dirty check", () => {
  const base = draft();
  for (const patch of [
    { kind: "http" },
    { target: "x" },
    { tool: "t" },
    { timeout_s: 60 },
    { manualText: "{}" },
  ]) {
    assert.equal(sameDraft(draft(patch), base), false, JSON.stringify(patch));
  }
  assert.equal(sameDraft(draft(), draft()), true);
});

test("the stages page merges on the quiet reload only", () => {
  assert.match(stagesPage, /import \{ mergeDrafts, type StageDraftLike \} from '@\/lib\/stageDrafts'/);
  assert.match(stagesPage, /const baselineDrafts = ref<Record<string, Draft>>\(\{\}\)/);
  assert.match(stagesPage, /drafts\.value = quiet \? mergeDrafts\(drafts\.value, baselineDrafts\.value, fresh\) : fresh/);
  assert.match(stagesPage, /baselineDrafts\.value = fresh/);
  // 原来那句整表覆盖没了：重读不再无条件冲掉整页草稿。
  assert.doesNotMatch(stagesPage, /drafts\.value = next/);
  // 保存后走的是静默重读。
  assert.match(stagesPage, /await load\(true\)/);
});
