/**
 * Saved filter views: name the filter you keep retyping, apply it in one click.
 *
 * The filters already live in the URL, so a refresh or a shared link restores
 * them — but "未归因的失败" still had to be re-picked every visit. A view stores
 * the non-default part of the current filter under a name, per project, in
 * localStorage (a personal habit, not team config: no server side).
 *
 * `lib/savedViews.ts` holds the pure rules (snapshot, trim, add/remove, match);
 * `composables/useSavedViews.ts` does storage and state; the browser walkthrough
 * (`saved_view_round_trip`) proves saving, applying, persisting and deleting.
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

const views = await import(pathToFileURL(join(uiRoot, "lib", "savedViews.ts")).href);

const executionsPage = read("services", "autotest", "ui", "src", "views", "Executions.vue");
const casesPage = read("services", "autotest", "ui", "src", "views", "Cases.vue");
const component = read("services", "autotest", "ui", "src", "components", "SavedViews.vue");
const composable = read("services", "autotest", "ui", "src", "composables", "useSavedViews.ts");

test("a snapshot keeps only what differs from the defaults", () => {
  const defaults = { status: "all", q: "", verdict: "" };
  assert.deepEqual(
    views.snapshotQuery({ status: "all", q: "", verdict: "" }, defaults),
    {},
    "an untouched filter has nothing worth saving",
  );
  assert.deepEqual(
    views.snapshotQuery({ status: "failed", q: "  ", verdict: "unattributed" }, defaults),
    { status: "failed", verdict: "unattributed" },
    "defaults and blank values stay out of the view",
  );
  assert.equal(views.isEmptyQuery({}), true);
  assert.equal(views.isEmptyQuery({ status: "failed" }), false);
});

test("saving refuses an empty name, an empty filter, a duplicate and the ninth view", () => {
  const query = { status: "failed" };
  const empty = views.addView([], "   ", query, "v1");
  assert.equal(empty.error, "给这个视图起个名字");
  assert.deepEqual(empty.list, []);

  const blank = views.addView([], "空视图", {}, "v1");
  assert.match(blank.error, /没有筛选/);

  const first = views.addView([], "失败的", query, "v1");
  assert.equal(first.error, "");
  assert.equal(first.list[0].name, "失败的");
  assert.deepEqual(first.list[0].query, query);

  const dup = views.addView(first.list, "失败的", { status: "running" }, "v2");
  assert.match(dup.error, /已经有一个叫「失败的」的视图/);
  assert.equal(dup.list.length, 1, "the duplicate does not replace the original");

  let list = [];
  for (let i = 0; i < views.MAX_VIEWS; i += 1) {
    list = views.addView(list, `视图 ${i}`, { q: String(i) }, `v${i}`).list;
  }
  assert.equal(list.length, views.MAX_VIEWS);
  assert.equal(list[0].name, `视图 ${views.MAX_VIEWS - 1}`, "the newest view is first");
  const overflow = views.addView(list, "第九个", { q: "x" }, "v99");
  assert.match(overflow.error, /最多存/);
  assert.equal(overflow.list.length, views.MAX_VIEWS);
});

test("removing a view leaves the rest alone", () => {
  const list = [
    { id: "a", name: "A", query: { q: "1" } },
    { id: "b", name: "B", query: { q: "2" } },
  ];
  assert.deepEqual(
    views.removeView(list, "a").map((view) => view.id),
    ["b"],
  );
  assert.equal(views.removeView(list, "missing").length, 2);
});

test("stored views are trimmed rather than trusted", () => {
  assert.deepEqual(views.parseViews(null), []);
  assert.deepEqual(views.parseViews("not json"), []);
  assert.deepEqual(views.parseViews('{"id":"x"}'), [], "an object is not a list");
  const parsed = views.parseViews(
    JSON.stringify([
      { id: "v1", name: "未归因", query: { verdict: "unattributed" } },
      { id: "", name: "没有 id", query: { q: "x" } },
      { id: "v2", name: "", query: { q: "x" } },
      { id: "v3", name: "空筛选", query: {} },
      { id: "v4", name: "带空值", query: { q: "", status: "failed", n: 3 } },
      "nonsense",
    ]),
  );
  assert.deepEqual(
    parsed.map((view) => view.id),
    ["v1", "v4"],
  );
  assert.deepEqual(parsed[1].query, { status: "failed" }, "blank and non-string values dropped");
});

test("two snapshots match regardless of key order", () => {
  assert.equal(views.sameQuery({ a: "1", b: "2" }, { b: "2", a: "1" }), true);
  assert.equal(views.sameQuery({ a: "1" }, { a: "1", b: "2" }), false);
  assert.equal(views.sameQuery({ a: "1" }, {}), false);
});

test("the pages mount one view strip over their own list query", () => {
  for (const [name, page] of [
    ["Executions.vue", executionsPage],
    ["Cases.vue", casesPage],
  ]) {
    assert.match(page, /from '@\/composables\/useSavedViews'/, name);
    assert.match(page, /<SavedViews/, `${name} renders the strip`);
    assert.match(page, /:save="saveView"/, name);
    assert.match(page, /@apply="applyView"/, name);
    assert.match(page, /FILTER_DEFAULTS/, `${name} shares one defaults object with the URL sync`);
  }
  assert.match(executionsPage, /useSavedViews\('executions', projectId, FILTER_DEFAULTS, listQuery\)/);
  assert.match(casesPage, /useSavedViews\('cases', projectId, FILTER_DEFAULTS, filters\)/);
});

test("the strip keeps its own errors and storage is keyed per project", () => {
  assert.match(component, /props\.save\(name\.value\)/, "the error message comes from the rules");
  assert.match(component, /role="alert"/, "the refusal is announced, not just coloured");
  assert.match(component, /:aria-pressed="view\.id === activeId"/, "the applied view is marked");
  assert.match(component, /删除视图 \$\{view\.name\}/, "the remove button has a name");
  assert.match(composable, /`autotest:views:\$\{viewKey\}:\$\{projectId\}`/);
  assert.match(composable, /localStorage\.getItem\(storageKey\)/);
  assert.match(composable, /localStorage\.setItem\(storageKey, JSON\.stringify\(next\)\)/);
});
