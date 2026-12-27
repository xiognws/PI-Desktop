/**
 * JUnit export from an execution: the document has existed behind the engine
 * route and the host listener for a while, but the workbench never offered it.
 *
 * The shell reads XML through the keep-listed `autotest.executions.junit`
 * method; the engine-served page falls back to the `/junit` route. Both paths
 * read the body once and build the same Blob download, named after the
 * execution so a CI drop folder stays readable. A host-core unit test pins the
 * host document to `autotest_db::junit::document` (the engine's bytes), and the
 * browser walkthrough (`junit_export_downloads_the_execution`) checks the real
 * download event.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const detailPage = read("services", "autotest", "ui", "src", "views", "ExecutionDetail.vue");
const hostExecutions = read("crates", "host-core", "src", "autotest", "executions.rs");
const rpc = read("crates", "host-core", "src", "rpc", "autotest_rpc.rs");
const ipc = read("apps", "desktop", "electron", "main", "ipc", "autotest-ipc.ts");

test("the detail page offers a JUnit download in the header", () => {
  assert.match(detailPage, /导出 JUnit/);
  assert.match(detailPage, /@click="exportJUnit"/);
  assert.match(detailPage, /:disabled="exporting \|\| !execution"/);
  assert.match(detailPage, /announce\(`已导出 JUnit/);
});

test("the shell reads through the host bridge and the engine page falls back", () => {
  assert.match(detailPage, /hostRead<\{ xml\?: string \}>\('autotest\.executions\.junit'/);
  assert.match(
    detailPage,
    /\/api\/projects\/\$\{projectId\}\/executions\/\$\{executionId\.value\}\/junit`/,
  );
  // Both paths agree on the shape: XML text, not a second client-side writer.
  assert.match(detailPage, /xml = String\(payload\?\.xml \?\? ''\)/);
  assert.match(detailPage, /xml = raw/);
  const readAt = detailPage.indexOf("const raw = await response.text()");
  const okAt = detailPage.indexOf("if (!response.ok)", readAt);
  assert.ok(readAt > 0 && okAt > readAt, "the response body is read before the ok check, once");
});

test("the downloaded file is named after the execution and is XML", () => {
  assert.match(detailPage, /const filename = `\$\{executionId\.value\}\.junit\.xml`/);
  assert.match(detailPage, /new Blob\(\[xml\], \{ type: 'application\/xml;charset=utf-8' \}\)/);
  assert.match(detailPage, /link\.download = filename/);
  assert.match(detailPage, /URL\.revokeObjectURL\(url\)/, "the object URL is released");
  assert.match(detailPage, /if \(!xml\.trim\(\)\) throw new Error\('返回了空的 JUnit XML'\)/);
});

test("the host reads the engine's document and the method is allow-listed", () => {
  assert.match(hostExecutions, /pub fn junit\(data_dir: &Path/);
  assert.match(hostExecutions, /autotest_db::junit::document\(&conn, execution_id\)/);
  assert.match(hostExecutions, /"executionId": execution_id, "xml": xml/);
  assert.match(rpc, /"autotest\.executions\.junit" =>/);
  assert.match(ipc, /"autotest\.executions\.junit",/);
});
