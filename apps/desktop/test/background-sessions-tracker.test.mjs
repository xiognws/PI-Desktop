/**
 * RUNTIME tests for the background-session tracker.
 *
 * Drives the tracker with a controllable port: first read, event-triggered
 * re-read, concurrent coalescing, dispose during a flight, publish
 * de-duplication, and failure recovery.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(root, "apps", "desktop", ".scratch", "pi-bg-tracker-"));
const bundlePath = join(temp, "tracker.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export {
        createBackgroundSessionTracker,
        backgroundSessionsFromTasks,
        EMPTY_BACKGROUND_SESSIONS,
      } from "./src/features/chat/background-tasks/background-sessions";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: bundlePath,
  bundle: true,
  platform: "node",
  format: "cjs",
});
const require = createRequire(import.meta.url);
const {
  createBackgroundSessionTracker,
  EMPTY_BACKGROUND_SESSIONS,
} = require(bundlePath);
after(async () => { await rm(temp, { recursive: true, force: true }); });

const task = (id, sessionId, state) => ({ id, sessionId, state });

/** A port whose reads and events the test drives by hand. */
function makePort() {
  const listeners = new Set();
  const pending = [];
  let listCalls = 0;
  return {
    get listCalls() { return listCalls; },
    get listenerCount() { return listeners.size; },
    list() {
      listCalls += 1;
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    emitChange() {
      for (const listener of [...listeners]) listener();
    },
    async resolveRead(index, tasks) {
      pending[index].resolve({ tasks });
      await Promise.resolve();
      await Promise.resolve();
    },
    async rejectRead(index, error) {
      pending[index].reject(error);
      await Promise.resolve();
      await Promise.resolve();
    },
    get pendingCount() { return pending.length; },
  };
}

const tick = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

test("start subscribes and reads once, then publishes the live sessions", async () => {
  const port = makePort();
  const seen = [];
  const tracker = createBackgroundSessionTracker(port, (next) => seen.push([...next].sort()));

  tracker.start();
  assert.equal(port.listenerCount, 1, "subscribed to host changes");
  assert.equal(port.listCalls, 1, "read immediately on start");

  await port.resolveRead(0, [task("1", "s-a", "running"), task("2", "s-b", "exited")]);
  assert.deepEqual(seen, [["s-a"]]);
  assert.deepEqual([...tracker.current()], ["s-a"]);
});

test("a host change re-reads and publishes the new set", async () => {
  const port = makePort();
  const seen = [];
  const tracker = createBackgroundSessionTracker(port, (next) => seen.push([...next].sort()));
  tracker.start();

  await port.resolveRead(0, []);
  assert.deepEqual(seen, [], "empty set equals the initial state, nothing published");

  port.emitChange();
  assert.equal(port.listCalls, 2, "event triggered a second read");
  await port.resolveRead(1, [task("1", "s-c", "running")]);
  assert.deepEqual(seen, [["s-c"]]);
});

test("events during an in-flight read coalesce into one follow-up read", async () => {
  const port = makePort();
  createBackgroundSessionTracker(port, () => {}).start();

  port.emitChange();
  port.emitChange();
  port.emitChange();
  assert.equal(port.listCalls, 1, "no parallel burst while a read is in flight");

  await port.resolveRead(0, [task("1", "s-a", "running")]);
  await tick();
  assert.equal(port.listCalls, 2, "exactly one coalesced follow-up read");
});

test("an identical set is not published twice", async () => {
  const port = makePort();
  let publishes = 0;
  const tracker = createBackgroundSessionTracker(port, () => { publishes += 1; });
  tracker.start();

  await port.resolveRead(0, [task("1", "s-a", "running")]);
  assert.equal(publishes, 1);

  port.emitChange();
  await port.resolveRead(1, [task("9", "s-a", "running")]);
  assert.equal(publishes, 1, "same session set, different task ids — no republish");
});

test("dispose drops the subscription and discards an in-flight result", async () => {
  const port = makePort();
  const seen = [];
  const tracker = createBackgroundSessionTracker(port, (next) => seen.push([...next]));
  tracker.start();

  tracker.dispose();
  assert.equal(port.listenerCount, 0, "unsubscribed from host changes");
  assert.equal(tracker.current(), EMPTY_BACKGROUND_SESSIONS);

  await port.resolveRead(0, [task("1", "s-a", "running")]);
  assert.deepEqual(seen, [], "result of the in-flight read is discarded");

  port.emitChange();
  assert.equal(port.listCalls, 1, "no further reads after dispose");
});

test("a failed read degrades to empty and the loop survives for the next event", async () => {
  const port = makePort();
  const seen = [];
  const tracker = createBackgroundSessionTracker(port, (next) => seen.push([...next]));
  tracker.start();

  await port.rejectRead(0, new Error("registry unavailable"));
  assert.deepEqual(seen, [], "failure publishes nothing and does not throw");

  port.emitChange();
  await port.resolveRead(1, [task("1", "s-a", "running")]);
  assert.deepEqual(seen, [["s-a"]], "recovers on the next host change");
});

test("start twice does not double-subscribe", async () => {
  const port = makePort();
  const tracker = createBackgroundSessionTracker(port, () => {});
  tracker.start();
  tracker.start();
  assert.equal(port.listenerCount, 1);
  assert.equal(port.listCalls, 1);
});
