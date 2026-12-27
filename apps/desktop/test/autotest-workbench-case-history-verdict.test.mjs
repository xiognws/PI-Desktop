/**
 * The case drawer's execution history says whether each red run was triaged.
 *
 * The decision lives in `execution_verdicts` and `attach` only knows rows keyed
 * by `id`; history rows key it as `execution_id`, so both the engine route and
 * the host read call `attach_by`. The row badge reuses the same dictionary the
 * executions list uses (`FAILURE_VERDICT`), so the words cannot drift.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const uiRoot = join(root, "services", "autotest", "ui", "src");
const historyNav = await import(pathToFileURL(join(uiRoot, "lib", "historyNav.ts")).href);

const casesPage = read("services", "autotest", "ui", "src", "views", "Cases.vue");
const engineCases = read("crates", "autotest-core", "src", "api", "cases.rs");
const hostCases = read("crates", "host-core", "src", "autotest", "cases.rs");
const verdicts = read("crates", "autotest-db", "src", "verdicts.rs");

test("every history read joins the verdict onto the execution id", () => {
  for (const [name, source] of [
    ["engine", engineCases],
    ["host", hostCases],
  ]) {
    assert.match(source, /let mut history =/, `${name} history is mutable`);
    assert.match(
      source,
      /autotest_db::verdicts::attach_by\(&conn, &mut history, "execution_id"\)/,
      `${name} joins the verdict`,
    );
  }
  assert.match(verdicts, /pub fn attach_by\(conn: &Connection, rows: &mut \[Value\], id_key: &str\)/);
  assert.match(verdicts, /attach_by\(conn, executions, "id"\)/, "attach delegates to the keyed form");
});

test("the drawer row shows the verdict with the shared dictionary", () => {
  assert.match(casesPage, /import \{[^}]*verdictKind[^}]*\} from '@\/lib\/verdictRules'/);
  assert.match(casesPage, /function historyVerdict\(row: any\)/);
  assert.match(casesPage, /styleOf\(FAILURE_VERDICT, kind\)/);
  assert.match(casesPage, /data-history-verdict/);
  assert.match(casesPage, /historyVerdict\(h\)\?\.label/);
  assert.match(casesPage, /h\.verdict\?\.note/);
});

test("a failed run's error rides on its own history row", () => {
  // The summary is the row's second line, whitespace flattened, full text in title.
  assert.match(casesPage, /function historyError\(row: any\)/);
  assert.match(casesPage, /String\(row\?\.error_message \?\? ''\)/);
  assert.match(casesPage, /replace\(\/\\s\+\/g, ' '\)/);
  assert.match(casesPage, /data-history-error/);
  assert.match(casesPage, /:title="historyError\(h\)"/);
  // Rows stay one click target for the whole block (name line + error line).
  assert.match(casesPage, /data-history-row/);
  // The detached "#id: error" list below the rows is gone.
  assert.doesNotMatch(casesPage, /#\{\{ h\.execution_id \}\}: \{\{ h\.error_message \}\}/);
});

test("arrow keys step through the history rows and stop at the ends", () => {
  // Down walks towards older runs, up walks back; both clamp at the ends.
  assert.equal(historyNav.neighborIndex(0, 5, 1), 1);
  assert.equal(historyNav.neighborIndex(4, 5, 1), 4);
  assert.equal(historyNav.neighborIndex(0, 5, -1), 0);
  assert.equal(historyNav.neighborIndex(2, 5, -1), 1);
  // Nothing in the list: the answer cannot move focus anywhere odd.
  assert.equal(historyNav.neighborIndex(0, 0, 1), 0);
  assert.equal(historyNav.neighborIndex(-1, 3, 1), 0);
  // The drawer wires it: the rows live in one list scope, arrows are prevented
  // from scrolling the drawer, and focus moves by index only.
  assert.match(casesPage, /import \{ edgeIndex, neighborIndex \} from '@\/lib\/historyNav'/);
  assert.match(casesPage, /function moveHistoryFocus\(event: KeyboardEvent, step: number\)/);
  assert.match(casesPage, /function historyRowsIn\(event: KeyboardEvent\)/);
  assert.match(casesPage, /closest\('\[data-history-list\]'\)/);
  assert.match(casesPage, /data-history-list/);
  assert.match(casesPage, /@keydown\.up\.prevent="moveHistoryFocus\(\$event, -1\)"/);
  assert.match(casesPage, /@keydown\.down\.prevent="moveHistoryFocus\(\$event, 1\)"/);
  assert.match(casesPage, /rows\[next\]\?\.focus\(\)/);
  // Enter is the button's own click — no duplicate handler needed.
  assert.doesNotMatch(casesPage, /@keydown\.enter/);
});

test("Home and End pick the first and last history row", () => {
  assert.equal(historyNav.edgeIndex(5, "first"), 0);
  assert.equal(historyNav.edgeIndex(5, "last"), 4);
  assert.equal(historyNav.edgeIndex(1, "last"), 0);
  // Empty list: nothing to focus, the caller skips the move.
  assert.equal(historyNav.edgeIndex(0, "first"), -1);
  assert.equal(historyNav.edgeIndex(0, "last"), -1);
  assert.match(casesPage, /function moveHistoryEdge\(event: KeyboardEvent, edge: 'first' \| 'last'\)/);
  assert.match(casesPage, /@keydown\.home\.prevent="moveHistoryEdge\(\$event, 'first'\)"/);
  assert.match(casesPage, /@keydown\.end\.prevent="moveHistoryEdge\(\$event, 'last'\)"/);
  assert.match(casesPage, /Home\/End 到首尾/);
});
