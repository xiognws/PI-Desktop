import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const uiRoot = join(root, "services", "autotest", "ui", "src");
const { matchesCaseQuery } = await import(pathToFileURL(join(uiRoot, "lib", "caseSearch.ts")).href);
const casesPage = read("services", "autotest", "ui", "src", "views", "Cases.vue");
const walkthrough = read("scripts", "autotest-ui-check.mjs");

const sample = {
  id: 7,
  name: "发动机启动后转速稳定测试",
  module: "发动机控制",
  tags: ["骨架", "回归"],
  precondition: "冷车",
};

test("an empty query keeps every case", () => {
  assert.equal(matchesCaseQuery(sample, ""), true);
  assert.equal(matchesCaseQuery(sample, "   "), true);
  assert.equal(matchesCaseQuery({}, ""), true);
});

test("name, module, tags and id all match, case-insensitively", () => {
  assert.equal(matchesCaseQuery(sample, "转速"), true);
  assert.equal(matchesCaseQuery(sample, "发动机控制"), true);
  assert.equal(matchesCaseQuery(sample, "骨架"), true);
  assert.equal(matchesCaseQuery(sample, "冷车"), true);
  // Title is a fallback name; a string tag list still matches.
  assert.equal(matchesCaseQuery({ title: "Brake Check" }, "brake"), true);
  assert.equal(matchesCaseQuery({ tags: "Smoke, Night" }, "night"), true);
  assert.equal(matchesCaseQuery(sample, "不存在的词"), false);
});

test("several words must all land, each on any field", () => {
  assert.equal(matchesCaseQuery(sample, "发动机 骨架"), true);
  assert.equal(matchesCaseQuery(sample, "发动机 不存在的词"), false);
  assert.equal(matchesCaseQuery(sample, "回归  转速"), true);
});

test("the case list filters and searches through this rule", () => {
  assert.match(casesPage, /import \{ matchesCaseQuery \} from '@\/lib\/caseSearch'/);
  assert.match(casesPage, /\n  q: '',/);
  assert.match(casesPage, /if \(!matchesCaseQuery\(c, filters\.value\.q\)\) return false/);
  assert.match(casesPage, /filters\.value = \{ q: '', module: '', priority: '', status: '', type: '', script: '' \}/);
  // The toolbar box the shortcut and the filter both drive.
  assert.match(casesPage, /v-model="filters\.q"\s+type="search"\s+data-case-search/);
  assert.match(walkthrough, /case_search_narrows_the_list/);
});

test("an empty search result names the query and offers to clear just the search", () => {
  assert.match(casesPage, /const searchQuery = computed\(\(\) => filters\.value\.q\.trim\(\)\)/);
  assert.match(casesPage, /function clearSearch\(\) \{\s*filters\.value\.q = ''/);
  // The empty state blames the search term only when there is one, and keeps
  // the total count so the reader knows the list is not actually empty.
  assert.match(casesPage, /searchQuery\s*\? `没有用例匹配「\$\{searchQuery\}」`/);
  assert.match(casesPage, /换个词试试，或清掉搜索看全部（一共 \$\{cases\.length\} 条）/);
  assert.match(casesPage, /data-clear-search[\s\S]{0,160}@click="clearSearch"/);
  assert.match(casesPage, /@click="clearSearch"[\s\S]{0,20}>清空搜索<\/button>/);
  // Clearing the search must not wipe the other filters, so the two buttons
  // stay separate entries.
  assert.match(casesPage, />清空全部筛选<\/button>/);
  assert.match(walkthrough, /case_search_empty_state_offers_clear/);
});
