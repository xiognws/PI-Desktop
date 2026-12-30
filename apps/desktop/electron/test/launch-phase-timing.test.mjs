/**
 * Unit tests for the launch phase clock.
 *
 * The clock is a diagnostic only: it appends NDJSON rows shaped like the
 * logger's, and a launch must survive it failing. Both are asserted here —
 * the rows carry the two numbers a slow launch is read off (`elapsedMs` since
 * the entry ran, `phaseMs` since the previous mark), and a directory that
 * cannot be written leaves the phase call itself throwing nothing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const { createLaunchPhaseClock } = await import("../main/launch-phase-timing.ts");

test("marks land in the lifecycle log as NDJSON with elapsed and phase timings", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-launch-phase-"));
  try {
    const clock = createLaunchPhaseClock(dataDir);
    clock.mark("launch.entry.evaluated");
    clock.mark("launch.electron.ready");
    clock.mark("launch.index.imported");

    const file = join(dataDir, "logs", "app", "lifecycle.log");
    const rows = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((row) => row.event),
      ["launch.entry.evaluated", "launch.electron.ready", "launch.index.imported"],
    );
    for (const row of rows) {
      assert.equal(row.channel, "app");
      assert.equal(row.category, "lifecycle");
      assert.equal(row.level, "info");
      assert.equal(typeof row.data.elapsedMs, "number");
      assert.equal(typeof row.data.phaseMs, "number");
      assert.ok(row.data.elapsedMs >= 0);
    }
    // Elapsed time only grows across marks, and phase time is the delta.
    assert.ok(rows[2].data.elapsedMs >= rows[0].data.elapsedMs);
    assert.equal(rows[0].data.phaseMs, rows[0].data.elapsedMs);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a mark against an unwritable data directory does not throw", () => {
  // A file where the directory should be: mkdir/appends below it fail.
  const dataDir = mkdtempSync(join(tmpdir(), "pi-launch-phase-bad-"));
  try {
    const clock = createLaunchPhaseClock(join(dataDir, "missing", "deeper"));
    assert.doesNotThrow(() => clock.mark("launch.entry.evaluated"));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
