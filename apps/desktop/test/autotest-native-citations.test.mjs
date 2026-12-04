/**
 * The knowledge page's "scripts citing this entry" column.
 *
 * This column used to be a permanent empty state, because the engine had no
 * entry → script index. It has one now, so the failure modes changed:
 *
 * 1. the page reads the rows and shows them — the title the engine stored and the
 *    line it counted, never a row the page assembled itself;
 * 2. "no script cites this" is only said when the engine answered with no rows; a
 *    failed read has to look like a failure, because an empty list there is a
 *    false claim of exactly the kind this column exists to remove;
 * 3. the three new catalog keys exist in all nine shipped locales with the same
 *    interpolation variables, so no locale ships an untranslated or broken row.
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

const wiki = await load("apps/desktop/src/features/surfaces/autotest/native/recipe-wiki.ts");
const { catalogs, en } = await load("packages/i18n/src/index.ts");

const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
const nativeDir = ["apps", "desktop", "src", "features", "surfaces", "autotest", "native"];
const page = read(...nativeDir, "KnowledgePage.tsx");
const hook = read(...nativeDir, "use-recipe-wiki.ts");

/** `a.b.c` looked up in a catalog. */
function catalogValue(catalog, key) {
  return key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), catalog);
}

/** The engine's answer for one entry, as `citations_payload` writes it. */
function entryAnswer(data = {}) {
  return {
    ok: true,
    summary: "「ReadDataByIdentifier」被 2 个脚本引用（3 处）",
    data: {
      entry: {
        id: 12,
        kind: "callable",
        name: "ReadDataByIdentifier",
        span: "doc-a:10-40",
      },
      entry_id: 12,
      scripts: [
        {
          id: "script_1",
          title: "test_read_vin.py",
          line: 5,
          verified_at: "2026-12-02T10:00:00",
        },
        { id: "script_1", title: "test_read_vin.py", line: 9, verified_at: "2026-12-02T10:00:00" },
        { id: "script_2", title: "test_read_vin_copy.py", line: 5, verified_at: "" },
      ],
      total: 3,
      scripts_citing: 2,
      ...data,
    },
  };
}

/* ------------------------------------------------------------ the rows arrive */

test("the engine's citation rows are copied, one per script and line", () => {
  const parsed = wiki.parseCitations(entryAnswer());
  assert.equal(parsed.entryName, "ReadDataByIdentifier");
  assert.equal(parsed.entryId, "12");
  assert.deepEqual(parsed.scripts, [
    { id: "script_1", title: "test_read_vin.py", line: 5, verifiedAt: "2026-12-02T10:00:00" },
    { id: "script_1", title: "test_read_vin.py", line: 9, verifiedAt: "2026-12-02T10:00:00" },
    { id: "script_2", title: "test_read_vin_copy.py", line: 5, verifiedAt: "" },
  ]);
  // Two rows for one script stay two rows: the page must not collapse them into
  // "cited at line 5" and lose the second place to look.
  assert.equal(parsed.scripts.filter((script) => script.id === "script_1").length, 2);
  // The line is the engine's number, not an offset this file could corrupt.
  assert.equal(parsed.scripts[1].line, 9);
});

test("a row the page could not show is dropped, not rendered blank", () => {
  const parsed = wiki.parseCitations(
    entryAnswer({ scripts: [{ line: 3 }, entryAnswer().data.scripts[0]] }),
  );
  assert.deepEqual(
    parsed.scripts.map((script) => script.id),
    ["script_1"],
    "an id-less, title-less row cannot be opened anywhere",
  );
});

/* ------------------------------------------------------------- the empty state */

test("no rows is an empty list, and nothing is invented to fill it", () => {
  const empty = wiki.parseCitations(entryAnswer({ scripts: [], total: 0, scripts_citing: 0 }));
  assert.deepEqual(empty.scripts, []);
  // The entry is still named: the page says *which* entry has no citation.
  assert.equal(empty.entryName, "ReadDataByIdentifier");

  // A shape this build does not know degrades to nothing instead of throwing on
  // render — the column then shows the empty state, which is honest.
  for (const payload of [null, undefined, 42, "text", [], {}, { data: { scripts: "no" } }]) {
    assert.deepEqual(wiki.parseCitations(payload).scripts, []);
    assert.equal(wiki.parseCitations(payload).entryName, "");
  }
});

/* ------------------------------------------------------------------ the page */

test("the page lists citations and keeps three separate states", () => {
  // The rows reach the block from the hook, so the block cannot be handed a
  // hard-coded list.
  assert.match(page, /<Citations items=\{wiki\.citations\} error=\{wiki\.citationsError\} \/>/);

  // A failed read comes first and is *not* the empty state: an empty list would
  // claim "no script cites this" about an index that could not be read.
  assert.match(page, /error \? \([\s\S]{0,600}data-nav="autotest-wiki-citations-failed"/);
  assert.match(page, /t\("autotest\.wiki\.citations\.failed", \{ detail: error \}\)/);
  assert.match(page, /\) : items\.length \? \(/);

  // Rows: the engine's title, the engine's line, and a passing time only when the
  // engine published one.
  assert.match(page, /data-nav="autotest-wiki-citations"/);
  assert.match(page, /\{script\.title \|\| script\.id\}/);
  assert.match(page, /t\("autotest\.wiki\.citations\.line", \{ line: script\.line \}\)/);
  assert.match(page, /script\.verifiedAt \? \(/);
  assert.match(page, /t\("autotest\.wiki\.citations\.verified", \{ at: script\.verifiedAt \}\)/);

  // And the empty state is still the empty state, under the same key.
  assert.match(page, /data-nav="autotest-wiki-citations-empty"/);
  assert.match(page, /t\("autotest\.wiki\.citations\.empty"\)/);

  // Nothing about the column is computed here: no line arithmetic, no span.
  assert.doesNotMatch(page, /charStart|charEnd/);
  assert.doesNotMatch(page, /line\s*[+-]\s*1/);
});

test("the hook asks the engine for the selected entry's citations", () => {
  assert.ok(hook.includes("/recipe/citations"), "the route is read");
  assert.match(hook, /query\(\{ entry_id: selectedId \}\)/);
  assert.match(hook, /parseCitations\(payload\)\.scripts/);
  // Every read goes through main, which is the only place that knows the port.
  assert.match(hook, /api\.autotestWorkbenchFetch\(path\)/);
  assert.doesNotMatch(hook, /fetch\(/);
  // A failure is kept apart from an empty answer.
  assert.match(hook, /setCitationsError\(failureLine\("recipe\/citations", error\)\)/);
  assert.match(hook, /setCitations\(\[\]\)/);
  // No write path from this column.
  assert.doesNotMatch(hook, /recipe\/rebuild/);
  assert.doesNotMatch(hook, /method:\s*"POST"/);
});

/* -------------------------------------------------------------- the catalogs */

test("the three new keys are shipped in every locale, with the same variables", () => {
  const keys = [
    "autotest.wiki.citations.line",
    "autotest.wiki.citations.verified",
    "autotest.wiki.citations.failed",
  ];
  const placeholders = (value) =>
    [...value.matchAll(/{{\s*([^},\s]+)[^}]*}}/g)].map((match) => match[1]).sort();

  for (const key of keys) {
    const reference = catalogValue(en, key);
    assert.equal(typeof reference, "string", `en is missing ${key}`);
    assert.ok(reference.trim().length > 0, key);
    for (const [id, catalog] of Object.entries(catalogs)) {
      const value = catalogValue(catalog, key);
      assert.equal(typeof value, "string", `${id} is missing ${key}`);
      assert.ok(value.trim().length > 0, `${id} ${key}`);
      assert.deepEqual(placeholders(value), placeholders(reference), `${id} ${key}`);
    }
  }

  // The empty state still exists everywhere — the column is allowed to be empty,
  // and it must be able to say so in the user's language.
  for (const [id, catalog] of Object.entries(catalogs)) {
    const value = catalogValue(catalog, "autotest.wiki.citations.empty");
    assert.equal(typeof value, "string", `${id}: citations.empty`);
    assert.ok(value.trim().length > 0, `${id}: citations.empty`);
  }
});
