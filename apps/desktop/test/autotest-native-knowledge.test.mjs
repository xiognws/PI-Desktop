/**
 * The knowledge base page is a projection of the recipe book, and it is only
 * worth having if it never becomes a second source of truth.
 *
 * Four things can go wrong without anything throwing, and each is pinned here:
 *
 * 1. the page starts composing facts — a span built from three numbers, a
 *    parameter list flattened into a sentence, a name repaired. The parsers are
 *    asserted to copy the engine's fields verbatim, and the page is asserted not
 *    to hold any literal that could stand in for a fact.
 * 2. an empty project renders as a working page with nothing on it, instead of a
 *    blank pane or a plausible default.
 * 3. `truncated` is shown, not swallowed: a budget that dropped entries has to
 *    say which section paid.
 * 4. the route wiring: `wiki` must be in `NATIVE_AUTOTEST_VIEWS` (or the Vue
 *    workbench paints over the React page) and the sidebar must have an entry
 *    (or the page is unreachable) — while the pipeline's own `knowledge` step
 *    keeps its workbench page.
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
const { NATIVE_AUTOTEST_VIEWS, isNativeAutotestView, shouldAttachWorkbench } = await load(
  "apps/desktop/src/features/surfaces/autotest/native/native-views.ts",
);
const { AUTOTEST_PIPELINE, AUTOTEST_WIKI_VIEW } = await load(
  "apps/desktop/src/features/surfaces/autotest/pipeline.ts",
);
const { en } = await load("packages/i18n/src/locales/en/index.ts");
const { zhCN } = await load("packages/i18n/src/locales/zh-CN/index.ts");

const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
const page = read(
  "apps",
  "desktop",
  "src",
  "features",
  "surfaces",
  "autotest",
  "native",
  "KnowledgePage.tsx",
);
const hook = read(
  "apps",
  "desktop",
  "src",
  "features",
  "surfaces",
  "autotest",
  "native",
  "use-recipe-wiki.ts",
);
const shell = read(
  "apps",
  "desktop",
  "src",
  "features",
  "surfaces",
  "autotest",
  "AutoTestSurfaceShell.tsx",
);

/** `a.b.c` looked up in a catalog. */
function catalogValue(catalog, key) {
  return key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), catalog);
}

/** The engine's answer for one entry, with the fields the page must copy. */
function entryPayload(overrides = {}) {
  return {
    id: 7,
    kind: "param",
    name: "uC_DOH_BUCK_FB",
    service: "",
    did: "",
    params: [
      {
        name: "voltage",
        type: "float",
        range: "0~30",
        description: "母线电压",
        unit: "V",
        default: 0,
      },
    ],
    returns: ["dict{code, value}"],
    errors: ["0x22/0x31 requestOutOfRange"],
    source_doc_id: "doc-42",
    char_start: 120,
    char_end: 158,
    span: "doc-42:120-158",
    status: "ok",
    updated_at: "2026-12-02T09:30:00",
    text: "### [param] uC_DOH_BUCK_FB\nparam voltage (float; 0~30) — 母线电压\nsource: doc-42:120-158\n",
    ...overrides,
  };
}

/* ------------------------------------------------------- facts come from data */

test("every value on the page is copied from an interface field", () => {
  const { entries, total } = wiki.parseContractList({
    ok: true,
    summary: "契约条目 1 条（全部）",
    data: { entries: [entryPayload()], total: 1, by_kind: { param: 1 } },
  });
  assert.equal(total, 1);
  const [entry] = entries;
  // Identifiers, citation and the record's own text, byte for byte.
  assert.equal(entry.name, "uC_DOH_BUCK_FB");
  assert.equal(entry.span, "doc-42:120-158");
  assert.equal(entry.sourceDocId, "doc-42");
  assert.equal(entry.charStart, 120);
  assert.equal(entry.charEnd, 158);
  assert.equal(entry.text, entryPayload().text);
  assert.deepEqual(entry.returns, ["dict{code, value}"]);
  assert.deepEqual(entry.errors, ["0x22/0x31 requestOutOfRange"]);
  // A parameter keeps its own keys, in the engine's order, unknown ones included:
  // nothing is dropped because this build has no label for it, and nothing is
  // joined into "voltage (float; 0~30) — 母线电压, V, 0".
  assert.equal(entry.params.length, 1);
  assert.deepEqual(entry.params[0], {
    name: "voltage",
    fields: [
      { key: "type", value: "float" },
      { key: "range", value: "0~30" },
      { key: "description", value: "母线电压" },
      { key: "unit", value: "V" },
      { key: "default", value: "0" },
    ],
  });

  // A span the engine did not publish stays empty; the page may not build one.
  const spanless = wiki.parseContractList({
    entries: [entryPayload({ span: undefined })],
    total: 1,
  }).entries[0];
  assert.equal(spanless.span, "", "a citation is never recomposed from start/end");

  // Kinds this build does not know still list their rows, after the known kinds.
  const groups = wiki.groupByKind(
    wiki.parseContractList({
      entries: [
        entryPayload({ id: 1, kind: "frame", name: "0x18FEF100" }),
        entryPayload({ id: 2, kind: "callable", name: "ReadDataByIdentifier" }),
      ],
      total: 2,
    }).entries,
  );
  assert.deepEqual(
    groups.map((group) => [group.kind, group.count]),
    [
      ["callable", 1],
      ["frame", 1],
    ],
  );
});

test("the page holds no literal that could stand in for a fact", () => {
  // Copy is i18n; a CJK or Cyrillic string in the TSX would be one language
  // shipping inside the component, and a hex literal would be a made-up entry.
  assert.doesNotMatch(page, /[\u3000-\u9fff]/);
  assert.doesNotMatch(page, /[\uac00-\ud7af]/);
  assert.doesNotMatch(page, /0x[0-9A-Fa-f]{2,}/);
  for (const source of [page, hook]) {
    // The type, not the English word: comments are allowed to say "any".
    assert.doesNotMatch(source, /[:<]\s*any\b|\bas\s+any\b/);
    assert.doesNotMatch(source, /@ts-ignore|@ts-expect-error/);
  }
  // The page cannot recompose a citation: it never touches the offsets at all.
  assert.doesNotMatch(page, /charStart|charEnd/);
  assert.match(page, /\{entry\.span\}/);
  assert.match(page, /\{entry\.text\}/);
  // Parameter keys and values are the record's, not a label lookup.
  assert.match(page, /\{field\.key\}/);
  assert.match(page, /\{field\.value\}/);
});

test("the hook reads the four recipe routes and no write path", () => {
  for (const route of [
    "/recipe/contract",
    "/recipe/exemplars",
    "/recipe/rules",
    "/recipe/context",
  ]) {
    assert.ok(hook.includes(`${route}\${query(`) || hook.includes(`${route}`), route);
  }
  assert.doesNotMatch(hook, /recipe\/rebuild/);
  // The search term goes to the engine, which owns "does this entry match".
  assert.match(hook, /query\(\{ q: settled \}\)/);
  // Every read goes through main: the renderer is not on the engine's origin.
  assert.match(hook, /api\.autotestWorkbenchFetch\(path\)/);
  assert.doesNotMatch(hook, /fetch\(/);
});

/* -------------------------------------------------------------- empty states */

test("a project with nothing in it renders empty states, not defaults", () => {
  const empty = wiki.parseContractList({ ok: true, data: { entries: [], total: 0 } });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.total, 0);
  assert.deepEqual(wiki.groupByKind(empty.entries), []);
  // A shape this build does not know degrades instead of throwing.
  for (const payload of [null, undefined, 42, "text", [], { entries: "no" }]) {
    assert.deepEqual(wiki.parseContractList(payload).entries, []);
    assert.deepEqual(wiki.parseExemplars(payload), []);
    assert.deepEqual(wiki.parseRules(payload), []);
    assert.equal(wiki.parseContext(payload), null);
  }
  // No exemplar means no tag to offer — the page does not invent one.
  assert.deepEqual(wiki.taskTagOptions([]), []);
  assert.deepEqual(
    wiki.taskTagOptions(wiki.parseExemplars({
      exemplars: [
        { id: 1, task_tag: "diag-read", title: "a", script: "x", verified_at: "" },
        { id: 2, task_tag: "diag-read", title: "b", script: "y", verified_at: "" },
        { id: 3, task_tag: "can-periodic", title: "c", script: "z", verified_at: "" },
      ],
    })),
    ["can-periodic", "diag-read"],
  );

  // The page names each empty state, in the catalog.
  for (const key of [
    "autotest.wiki.empty.list",
    "autotest.wiki.empty.match",
    "autotest.wiki.empty.detail",
    "autotest.wiki.citations.empty",
    "autotest.wiki.exemplars.empty",
    "autotest.wiki.rules.empty",
    "autotest.wiki.detail.noParams",
    "autotest.wiki.detail.noReturns",
    "autotest.wiki.detail.noErrors",
  ]) {
    const value = catalogValue(en, key);
    assert.equal(typeof value, "string", `missing catalog key ${key}`);
    assert.ok(value.trim().length > 0, key);
  }
  assert.match(page, /t\("autotest\.wiki\.empty\.list"\)/);
  assert.match(page, /t\("autotest\.wiki\.empty\.match"\)/);
  assert.match(page, /t\("autotest\.wiki\.citations\.empty"\)/);
});

/* ---------------------------------------------------------------- truncation */

test("a truncated context says so, and says which section paid", () => {
  const truncated = wiki.parseContext({
    ok: true,
    summary: "diag-read 上下文：120 / 100 字符，4 段，已按预算裁剪",
    data: {
      project_id: "p1",
      task_tag: "diag-read",
      budget_chars: 100,
      chars: 120,
      truncated: true,
      contract_entries: 2,
      exemplars: 0,
      rules: 0,
      sections: [
        { name: "task", chars: 60, items: 1, dropped: 0, truncated: false },
        { name: "contract", chars: 60, items: 2, dropped: 1, truncated: true },
        { name: "exemplars", chars: 0, items: 0, dropped: 2, truncated: true },
        { name: "rules", chars: 0, items: 0, dropped: 1, truncated: true },
      ],
      prompt: "## Instruction\n\nwrite a diag read case\n",
    },
  });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.budget, 100);
  assert.equal(truncated.chars, 120);
  assert.equal(truncated.taskTag, "diag-read");
  assert.deepEqual(
    truncated.sections.map((section) => [section.name, section.items, section.dropped]),
    [
      ["task", 1, 0],
      ["contract", 2, 1],
      ["exemplars", 0, 2],
      ["rules", 0, 1],
    ],
  );
  assert.deepEqual(wiki.contextTruncation(truncated), {
    truncated: true,
    droppedItems: 4,
    droppedSections: ["contract", "exemplars", "rules"],
  });

  // A context that fits reports nothing dropped, so the hint is not always on.
  const intact = wiki.parseContext({
    data: {
      task_tag: "diag-read",
      budget_chars: 12000,
      chars: 405,
      truncated: false,
      sections: [{ name: "task", chars: 160, items: 1, dropped: 0, truncated: false }],
      prompt: "## Instruction\n",
    },
  });
  assert.deepEqual(wiki.contextTruncation(intact), {
    truncated: false,
    droppedItems: 0,
    droppedSections: [],
  });

  // The page renders the flag, not a silent section list.
  assert.match(page, /t\("autotest\.wiki\.preview\.truncated"/);
  assert.match(page, /t\("autotest\.wiki\.preview\.intact"\)/);
  assert.match(page, /data-truncated=\{context\.truncated \? "true" : undefined\}/);
  assert.match(page, /contextTruncation\(context\)/);
  assert.equal(
    typeof catalogValue(en, "autotest.wiki.preview.truncated"),
    "string",
  );
});

/* ------------------------------------------------------- route and sidebar */

test("the page is a native view with a sidebar entry of its own", () => {
  assert.equal(isNativeAutotestView(AUTOTEST_WIKI_VIEW), true);
  assert.equal(NATIVE_AUTOTEST_VIEWS.has(AUTOTEST_WIKI_VIEW), true);
  // A native route detaches the workbench instead of stacking under it.
  assert.equal(
    shouldAttachWorkbench({ active: true, overlaysOpen: false, view: AUTOTEST_WIKI_VIEW }),
    false,
  );
  // The parse step keeps its own page: `knowledge` is a pipeline stage, and
  // claiming it here would take the workbench's knowledge view away.
  assert.ok(AUTOTEST_PIPELINE.some((stage) => stage.path === "knowledge"));
  assert.equal(isNativeAutotestView("knowledge"), false);

  // The shell draws the page for that view and gives it a way in.
  assert.match(shell, /view === AUTOTEST_WIKI_VIEW \? \(\s*<KnowledgePage/);
  assert.match(shell, /data-nav="autotest-nav-wiki"/);
  assert.match(shell, /t\("autotest\.wiki\.nav"\)/);
  assert.match(
    shell,
    /go\(`\/project\/\$\{projectId\}\/\$\{AUTOTEST_WIKI_VIEW\}`\)/,
  );

  // Both names exist in every shipped catalog — the parity test in
  // packages/i18n owns the full key set, this pins the two the shell uses.
  for (const catalog of [en, zhCN]) {
    for (const key of [
      "autotest.wiki.nav",
      "autotest.wiki.title",
      "autotest.wiki.loading",
      "autotest.wiki.failedTitle",
      "autotest.wiki.retry",
    ]) {
      assert.equal(typeof catalogValue(catalog, key), "string", key);
    }
  }
  assert.equal(catalogValue(zhCN, "autotest.wiki.nav"), "知识库");
});

/* ------------------------------------------------------------ design system */

test("the page is built from the shared primitives", () => {
  assert.match(
    page,
    /import \{ Badge, Button, Input, Panel, Select, TooltipButton \} from "\.\.\/\.\.\/\.\.\/\.\.\/components\/ui"/,
  );
  for (const primitive of ["<Button", "<Badge", "<Panel", "<Select", "<Input", "<TooltipButton"]) {
    assert.ok(page.includes(primitive), `expected the page to use ${primitive}`);
  }
  assert.doesNotMatch(page, /<button\b/);
  assert.doesNotMatch(page, /<input\b/);
  assert.doesNotMatch(page, /<select\b/);
  assert.doesNotMatch(page, /<textarea\b/);
  assert.doesNotMatch(page, /className=\{?"(btn|badge|field-input|field-select)/);
});
