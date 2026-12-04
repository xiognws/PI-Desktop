/**
 * "Switching pages stutters" has to become a number before it can be fixed.
 *
 * The long-task observer is where that number comes from: any main-thread block
 * over 50 ms is exactly the stutter a person feels, and the attribution says
 * which frame did it. These tests pin the two things that would silently make
 * the record useless — the threshold and a reporting throw.
 */
import assert from "node:assert/strict";

import test from "node:test";

const { installPerfGuard, LONG_TASK_REPORT_MS } = await import("../src/lib/perf-guard.ts");

/** A fake observer that lets the test deliver entries by hand. */
function fakeObserver() {
  let callback = null;
  const state = { observed: null, disconnected: 0 };
  return {
    state,
    factory: (next) => {
      callback = next;
      return {
        observe: (options) => {
          state.observed = options;
        },
        disconnect: () => {
          state.disconnected += 1;
        },
      };
    },
    emit: (...entries) => callback(entries),
  };
}

test("a stall over the threshold is reported with its duration and origin", () => {
  const messages = [];
  const fake = fakeObserver();
  const dispose = installPerfGuard({
    report: (message) => messages.push(message),
    observerFactory: fake.factory,
  });

  fake.emit({ duration: 320, startTime: 1200, attribution: [{ containerType: "Window" }] });

  assert.equal(messages.length, 1);
  assert.match(messages[0], /longtask 320ms/);
  assert.match(messages[0], /where=Window/);
  assert.match(messages[0], /at=1200ms/);
  dispose();
  assert.equal(fake.state.disconnected, 1);
});

test("work below the threshold is silent — a healthy session must not spam the log", () => {
  const messages = [];
  const fake = fakeObserver();
  installPerfGuard({
    report: (message) => messages.push(message),
    observerFactory: fake.factory,
  });

  fake.emit({ duration: 49 }, { duration: 50 }, { duration: LONG_TASK_REPORT_MS - 1 });

  assert.deepEqual(messages, []);
});

test("a stall with no attribution still names something", () => {
  const messages = [];
  const fake = fakeObserver();
  installPerfGuard({
    report: (message) => messages.push(message),
    observerFactory: fake.factory,
  });

  fake.emit({ duration: 150, name: "self" });

  assert.match(messages[0], /where=self/);
});

test("the observer asks for long tasks, including ones that happened before install", () => {
  const fake = fakeObserver();
  installPerfGuard({ report: () => undefined, observerFactory: fake.factory });
  assert.deepEqual(fake.state.observed, { type: "longtask", buffered: true });
});

test("a platform without PerformanceObserver installs nothing and throws nothing", () => {
  const dispose = installPerfGuard({ observerFactory: () => null });
  assert.equal(typeof dispose, "function");
  dispose();
});

test("a throwing reporter cannot break the observer", () => {
  let calls = 0;
  const fake = fakeObserver();
  installPerfGuard({
    report: () => {
      calls += 1;
      throw new Error("console is gone");
    },
    observerFactory: fake.factory,
  });

  fake.emit({ duration: 120 }, { duration: 130 });
  assert.equal(calls, 2, "every entry is still attempted");
});

test("a malformed duration is skipped instead of printed as NaN", () => {
  const messages = [];
  const fake = fakeObserver();
  installPerfGuard({
    report: (message) => messages.push(message),
    observerFactory: fake.factory,
  });

  fake.emit({ duration: Number.NaN }, { duration: 200 });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /longtask 200ms/);
});
