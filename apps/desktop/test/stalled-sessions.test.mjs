/**
 * Stalled-session timing, driven by an injected clock/event port and a fake
 * interval — no DOM, no real timer.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(root, "apps", "desktop", ".scratch", "pi-stalled-"));
const bundlePath = join(temp, "stalled.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export {
        STALL_AFTER_MS,
        EMPTY_STALLED_SESSIONS,
        stalledSessionsFromActivity,
        createStalledSessionTracker,
      } from "./src/features/chat/turn-liveness/stalled-sessions";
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
  STALL_AFTER_MS,
  EMPTY_STALLED_SESSIONS,
  stalledSessionsFromActivity,
  createStalledSessionTracker,
} = require(bundlePath);
after(async () => rm(temp, { recursive: true, force: true }));

/** A harness that replaces setInterval with a manually drivable tick. */
function harness(running) {
  let clock = 1_000_000;
  let fire;
  let unsub;
  let emitEvent;
  const published = [];
  const original = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  globalThis.setInterval = (fn) => { fire = fn; return { fn }; };
  globalThis.clearInterval = () => { fire = undefined; };
  const tracker = createStalledSessionTracker(
    {
      subscribe(cb) { emitEvent = cb; return () => { unsub = true; }; },
      runningSessions: () => running(),
      now: () => clock,
      intervalMs: 5_000,
    },
    (next) => published.push(next),
  );
  return {
    tracker,
    published,
    advance(ms) { clock += ms; },
    tick() { fire?.(); },
    event(id) { emitEvent?.(id); },
    stopped() { return unsub === true; },
    restore() { globalThis.setInterval = original; globalThis.clearInterval = originalClear; },
  };
}

test("pure reducer: a running session silent past the window is stalled", () => {
  const result = stalledSessionsFromActivity({
    lastEventAt: new Map([["s1", 1000]]),
    running: new Set(["s1"]),
    now: 1000 + STALL_AFTER_MS,
  });
  assert.deepEqual([...result], ["s1"]);
});

test("pure reducer: silence just under the window is not stalled", () => {
  const result = stalledSessionsFromActivity({
    lastEventAt: new Map([["s1", 1000]]),
    running: new Set(["s1"]),
    now: 1000 + STALL_AFTER_MS - 1,
  });
  assert.equal(result, EMPTY_STALLED_SESSIONS);
});

test("pure reducer: a session that stopped running is never stalled", () => {
  const result = stalledSessionsFromActivity({
    lastEventAt: new Map([["s1", 1000]]),
    running: new Set(),
    now: 1000 + STALL_AFTER_MS * 2,
  });
  assert.equal(result, EMPTY_STALLED_SESSIONS);
});

test("pure reducer: never-seen running session gets no verdict", () => {
  const result = stalledSessionsFromActivity({
    lastEventAt: new Map(),
    running: new Set(["s1"]),
    now: 1000 + STALL_AFTER_MS * 2,
  });
  assert.equal(result, EMPTY_STALLED_SESSIONS);
});

test("tracker: first sight baselines, then silence stalls on a later check", () => {
  const h = harness(() => new Set(["s1"]));
  h.tracker.start();
  assert.deepEqual(h.published, []);
  h.advance(STALL_AFTER_MS);
  h.tick();
  assert.deepEqual([...h.published.at(-1)], ["s1"]);
  h.tracker.dispose();
  h.restore();
});

test("tracker: a fresh event resets the silence clock", () => {
  const h = harness(() => new Set(["s1"]));
  h.tracker.start();
  h.advance(STALL_AFTER_MS - 1);
  h.event("s1");
  h.tick();
  assert.deepEqual(h.published, []);
  h.advance(STALL_AFTER_MS);
  h.tick();
  assert.deepEqual([...h.published.at(-1)], ["s1"]);
  h.tracker.dispose();
  h.restore();
});

test("tracker: an identical stalled set is not republished", () => {
  const h = harness(() => new Set(["s1"]));
  h.tracker.start();
  h.advance(STALL_AFTER_MS);
  h.tick();
  const count = h.published.length;
  h.advance(5_000);
  h.tick();
  h.advance(5_000);
  h.tick();
  assert.equal(h.published.length, count);
  h.tracker.dispose();
  h.restore();
});

test("tracker: a turn that stops running drops out of the stalled set", () => {
  let running = new Set(["s1"]);
  const h = harness(() => running);
  h.tracker.start();
  h.advance(STALL_AFTER_MS);
  h.tick();
  assert.deepEqual([...h.published.at(-1)], ["s1"]);
  running = new Set();
  h.tick();
  assert.deepEqual(h.published.at(-1), EMPTY_STALLED_SESSIONS);
  h.tracker.dispose();
  h.restore();
});

test("tracker: dispose is final — no event or tick publishes after it", () => {
  const h = harness(() => new Set(["s1"]));
  h.tracker.start();
  h.advance(STALL_AFTER_MS);
  h.tick();
  const count = h.published.length;
  h.tracker.dispose();
  assert.equal(h.stopped(), true);
  h.advance(STALL_AFTER_MS);
  h.tick();
  h.event("s1");
  assert.equal(h.published.length, count);
  h.restore();
});
