import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = join(root, "apps", "desktop", ".scratch");
const temp = await mkdtemp(join(scratch, "pi-bg-sessions-"));
const entry = join(temp, "bg.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export { backgroundSessionsFromTasks, EMPTY_BACKGROUND_SESSIONS } from "./src/features/chat/background-tasks/background-sessions";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "cjs",
});
const require = createRequire(import.meta.url);
const { backgroundSessionsFromTasks, EMPTY_BACKGROUND_SESSIONS } = require(entry);
after(async () => { await rm(temp, { recursive: true, force: true }); });

const task = (id, sessionId, state) => ({ id, sessionId, state, command: "", commandShellId: "", elapsedMs: 0 });

test("only running tasks mark a session as having background work", () => {
  const set = backgroundSessionsFromTasks([
    task("1", "s-a", "running"),
    task("2", "s-b", "exited"),
    task("3", "s-c", "failed"),
    task("4", "s-d", "stopped"),
  ]);
  assert.deepEqual([...set], ["s-a"]);
});

test("multiple tasks in one session collapse to a single id", () => {
  const set = backgroundSessionsFromTasks([
    task("1", "s-a", "running"),
    task("2", "s-a", "running"),
  ]);
  assert.equal(set.size, 1);
  assert.ok(set.has("s-a"));
});

test("a running and a finished task in the same session still mark it", () => {
  const set = backgroundSessionsFromTasks([
    task("1", "s-a", "exited"),
    task("2", "s-a", "running"),
  ]);
  assert.ok(set.has("s-a"));
});

test("empty registry and empty session ids yield the stable empty set", () => {
  assert.equal(backgroundSessionsFromTasks([]), EMPTY_BACKGROUND_SESSIONS);
  const set = backgroundSessionsFromTasks([task("1", "", "running")]);
  assert.equal(set.size, 0, "a task with no session id never marks a session");
});
