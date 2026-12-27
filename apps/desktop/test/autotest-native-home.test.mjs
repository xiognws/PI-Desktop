/**
 * The AutoTest home — the project list the client draws itself.
 *
 * The surface's pane holds either the embedded Vue workbench or a page the client
 * draws. The workbench's home is where a project is opened, and before this page
 * existed the pane rendered nothing at all in that state: the seven menu steps
 * and the overview were gated on a project id that only the Vue page could
 * supply, so a workbench view that never got placed left an empty content area,
 * a working-looking shell, and no way to open a project. Two things follow, and
 * both are pinned here:
 *
 * 1. the parser. The payload is HTTP (`unknown`), ids are directory names, and an
 *    entry without an id is not openable — a row that cannot do anything must not
 *    be drawn;
 * 2. the wiring. The pane renders the list when no project is open, it asks the
 *    engine through main (`autotestWorkbenchFetch`, `/api/` only) rather than a
 *    second path to the same bytes, and it carries no copy of its own.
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

const { parseProjects, projectLabel } = await load(
  "apps/desktop/src/features/surfaces/autotest/native/project-list.ts",
);
const { en } = await load("packages/i18n/src/locales/en/index.ts");

const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
const page = read(
  "apps",
  "desktop",
  "src",
  "features",
  "surfaces",
  "autotest",
  "native",
  "ProjectHomePage.tsx",
);
const hook = read(
  "apps",
  "desktop",
  "src",
  "features",
  "surfaces",
  "autotest",
  "native",
  "use-project-list.ts",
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

/** `a.b.c` looked up in the English catalog. */
function catalogValue(key) {
  return key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), en);
}

/* -------------------------------------------------------------------- parser */

test("a project without an id is not a row, because it cannot be opened", () => {
  const rows = parseProjects({
    projects: [
      { id: "proj_1", name: "座舱 ECU", description: "S7", type: "ECU" },
      { name: "no id at all" },
      { id: "", name: "empty id" },
      "not an object",
      null,
    ],
  });
  assert.deepEqual(rows, [
    { id: "proj_1", name: "座舱 ECU", description: "S7", type: "ECU" },
  ]);
});

test("a payload this file does not know about degrades to an empty list", () => {
  assert.deepEqual(parseProjects(null), []);
  assert.deepEqual(parseProjects(undefined), []);
  assert.deepEqual(parseProjects("nope"), []);
  assert.deepEqual(parseProjects({}), []);
  assert.deepEqual(parseProjects({ projects: {} }), []);
  assert.deepEqual(parseProjects({ data: { projects: [{ id: "x" }] } }), []);
});

test("a row falls back to the directory name, which is the project's own id", () => {
  // The engine names the id after the directory and copies every other field from
  // `project.json`, so a project written before `name` existed still reads.
  const [row] = parseProjects({ projects: [{ id: "proj_625ad13e" }] });
  assert.equal(row.name, "");
  assert.equal(projectLabel(row), "proj_625ad13e");
  assert.equal(projectLabel({ id: "a", name: "Named" }), "Named");
});

/* --------------------------------------------------------------------- wiring */

test("the pane lists the projects when none is open", () => {
  // The branch that used to render `null` and leave the pane empty.
  assert.match(shell, /\) : projectId \? null : \(/);
  assert.match(shell, /<ProjectHomePage\s+port=\{service\.port\}/);
  // Opening a row is the surface's own navigation, so it goes through the click
  // handler rather than the workbench's router.
  assert.match(shell, /onOpen=\{\(id\) => void go\(`\/project\/\$\{id\}\/\$\{AUTOTEST_OVERVIEW_VIEW\}`\)\}/);
  // The native-route branch is untouched: a client-drawn route still detaches the
  // view instead of stacking the two layers.
  assert.match(shell, /native \? \(\s*\n\s*view === /);
});

test("the list is read through main, on the host's project-list read", () => {
  // ADR 0413 step B: the host reads the projects root itself, so the list no
  // longer goes through the loopback proxy — and the renderer still never
  // touches disk or the engine's origin.
  assert.match(hook, /api\s*\.autotestCall<\{ projects\?: unknown \}>\("autotest\.projects\.list"\)/);
  assert.doesNotMatch(hook, /fetch\(/);
  assert.doesNotMatch(hook, /autotestWorkbenchFetch/);
  assert.match(hook, /if \(!port\) \{/);
});

test("the page is built from the shared primitives and carries no copy of its own", () => {
  assert.match(
    page,
    /import \{ Button, Panel, TooltipButton \} from "\.\.\/\.\.\/\.\.\/\.\.\/components\/ui"/,
  );
  assert.doesNotMatch(page, /<button\b/);
  assert.doesNotMatch(page, /<input\b/);
  assert.doesNotMatch(page, /[\u3000-\u9fff]/);
  assert.doesNotMatch(page, /[\uac00-\ud7af]/);
  for (const source of [page, hook]) {
    assert.doesNotMatch(source, /\bany\b/);
    assert.doesNotMatch(source, /@ts-ignore|@ts-expect-error/);
  }
  // Managing projects stays the workbench's job; this page only offers its window.
  assert.match(page, /api\.autotestWorkbenchOpenWindow\(\)/);
  // The one list has a refresh and a way in, both keyboard reachable.
  assert.match(page, /data-nav="autotest-home-refresh"/);
  assert.match(page, /data-nav="autotest-home-open"/);
});

test("every key the page asks for exists in the catalog", () => {
  const keys = [...page.matchAll(/t\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.ok(keys.length >= 8, `expected the page's copy to come from the catalog, saw ${keys}`);
  for (const key of new Set(keys)) {
    assert.equal(typeof catalogValue(key), "string", `missing catalog key ${key}`);
  }
  // The home block is a complete set, not a couple of stragglers.
  assert.equal(typeof en.autotest.home.title, "string");
  assert.equal(typeof en.autotest.home.lede, "string");
});
