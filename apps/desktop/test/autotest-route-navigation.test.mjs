/**
 * The AutoTest sidebar follows the page, not the click that opened it.
 *
 * The workbench routes itself: a project card opens `/project/<id>/pipeline`
 * inside the same document, and the surface only learns about it from the path
 * main reports. Two things can silently break that:
 *
 * 1. main reporting a cached URL instead of the page's real one — then the menu
 *    never sees a project, and its rows stay `aria-disabled` over an open
 *    project (that was the live defect; `autotest-workbench-view.test.mjs`
 *    pins the view side);
 * 2. the surface reading the route only when its own navigation token changes,
 *    so a route the page opened itself is never re-read.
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

const { parseLocation, projectRowDisabled } = await import(
  pathToFileURL(
    join(root, "apps", "desktop", "src", "features", "surfaces", "autotest", "location.ts"),
  ).href
);

const surfaceSource = readFileSync(
  join(
    root,
    "apps",
    "desktop",
    "src",
    "features",
    "surfaces",
    "autotest",
    "AutoTestSurfaceShell.tsx",
  ),
  "utf8",
);

test("a path the page opened itself becomes a project id", () => {
  // What the workbench reports after a project card is clicked.
  assert.deepEqual(parseLocation("/project/p1/pipeline"), {
    projectId: "p1",
    view: "pipeline",
  });
  // Project ids are opaque and may need decoding.
  assert.equal(parseLocation("/project/a%20b/cases").projectId, "a b");
  // The home route has no project, and neither does anything unparseable.
  assert.deepEqual(parseLocation("/"), { projectId: "", view: "" });
  assert.deepEqual(parseLocation(""), { projectId: "", view: "" });
});

test("the rows that need a project are enabled exactly when one is known", () => {
  const opened = parseLocation("/project/p1/pipeline");
  assert.equal(
    projectRowDisabled(opened.projectId),
    undefined,
    "a project is open: the overview, the recipe book and the steps are reachable",
  );
  // The same rows are gated while the page is on the project list.
  assert.equal(projectRowDisabled(parseLocation("/").projectId), true);
});

test("the surface re-reads the route on an interval, not only on its own click", () => {
  assert.match(surfaceSource, /const LOCATION_POLL_MS = 1_500;/);
  // `read()` fires once immediately and then on a timer: `navToken` only
  // discards a reply that started before a click, it never drives the read.
  assert.match(surfaceSource, /read\(\);\s*const timer = window\.setInterval\(read, LOCATION_POLL_MS\);/);
  assert.match(
    surfaceSource,
    /window\.clearInterval\(timer\);\s*\};\s*\}, \[setRoute, state, visible\]\);/,
  );
  // The answer becomes the route the rows read: project id included.
  assert.match(
    surfaceSource,
    /const next = parseLocation\(result\.path\);\s*setRoute\(\{ projectId: next\.projectId, view: next\.view \}\);/,
  );
});

test("every project row asks the same helper whether it is reachable", () => {
  // Overview, recipe book and each step, counted rather than trusted.
  const uses = surfaceSource.match(/aria-disabled=\{projectRowDisabled\(projectId\)\}/g) ?? [];
  assert.equal(uses.length, 3, "overview, wiki and the pipeline rows");
  assert.doesNotMatch(surfaceSource, /aria-disabled=\{projectId \?/, "no inline copy of the rule");
  // The parsing rule has one home, which is what the test above exercises.
  assert.doesNotMatch(surfaceSource, /function parseLocation/);
  assert.match(
    surfaceSource,
    /import \{ parseLocation, projectRowDisabled \} from "\.\/location";/,
  );
  assert.match(surfaceSource, /data-nav="autotest-nav-wiki"[\s\S]{0,220}aria-disabled=\{projectRowDisabled\(projectId\)\}/);
});
