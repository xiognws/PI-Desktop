/**
 * The health sample is the only thing that survives a run killed from outside:
 * `TerminateProcess` writes no exit reason and no dump, so a minute-by-minute
 * record of memory, live turns and event rate is what a later investigation has
 * to read. These tests pin the parts that would silently produce a useless
 * record — the counter drain, the unit conversion, and the interval.
 */
import assert from "node:assert/strict";

import test from "node:test";

const { createHealthCounters, createHealthSampler, readHealthSample } = await import(
  "../electron/main/runtime/health-sample.ts"
);

const GB = 1024;

function metrics() {
  return [
    { pid: 100, type: "Browser", memory: { workingSetSize: 300 * GB }, cpu: { percentCPUUsage: 12.34 } },
    { pid: 200, type: "Tab", memory: { workingSetSize: 150 * GB }, cpu: { percentCPUUsage: 0 } },
  ];
}

test("counters drain to zero, so a rate is per window and not cumulative", () => {
  const counters = createHealthCounters();
  counters.agentEvent();
  counters.agentEvent();
  counters.streamEvent();
  assert.deepEqual(counters.drain(), { agentEvents: 2, streamEvents: 1 });
  assert.deepEqual(counters.drain(), { agentEvents: 0, streamEvents: 0 }, "a drained counter starts again at zero");
});

test("a sample converts Electron's kilobytes to megabytes and counts per second", () => {
  const sample = readHealthSample({
    startedAtMs: 1_000,
    nowMs: 61_000,
    runningTurns: 3,
    drained: { agentEvents: 600, streamEvents: 300 },
    elapsedSec: 60,
    appMetrics: metrics(),
  });
  assert.equal(sample.uptimeSec, 60);
  assert.equal(sample.runningTurns, 3);
  assert.equal(sample.agentEvents, 600);
  assert.equal(sample.streamEvents, 300);
  assert.equal(sample.agentEventsPerSec, 10);
  assert.deepEqual(
    sample.processes.map((entry) => [entry.pid, entry.type, entry.memoryMb, entry.cpuPercent]),
    [
      [100, "Browser", 300, 12.3],
      [200, "Tab", 150, 0],
    ],
  );
  assert.ok(sample.rssMb > 0, "the process's own memory is reported");
});

test("a zero-length window never divides by zero", () => {
  const sample = readHealthSample({
    startedAtMs: 5_000,
    nowMs: 5_000,
    runningTurns: 0,
    drained: { agentEvents: 7, streamEvents: 0 },
    elapsedSec: 0,
    appMetrics: [],
  });
  assert.equal(sample.agentEventsPerSec, 0);
  assert.deepEqual(sample.processes, []);
});

test("a metric without memory or cpu is reported as zero instead of throwing", () => {
  const sample = readHealthSample({
    startedAtMs: 0,
    nowMs: 1_000,
    runningTurns: 0,
    drained: { agentEvents: 0, streamEvents: 0 },
    elapsedSec: 1,
    appMetrics: [{ pid: 7, type: "Utility" }],
  });
  assert.deepEqual(sample.processes, [{ pid: 7, type: "Utility", memoryMb: 0, cpuPercent: 0 }]);
});

test("the sampler logs on its interval and stops when asked", () => {
  const samples = [];
  let handler = null;
  let cleared = 0;
  const clock = { now: 10_000 };
  const counters = createHealthCounters();
  const sampler = createHealthSampler({
    counters,
    runningTurns: () => 2,
    appMetrics: metrics,
    log: (sample) => samples.push(sample),
    intervalMs: 60_000,
    now: () => clock.now,
    setIntervalImpl: (next) => {
      handler = next;
      return { unref() {} };
    },
    clearIntervalImpl: () => {
      cleared += 1;
      handler = null;
    },
  });

  sampler.start();
  assert.equal(handler !== null, true, "the interval is armed");
  clock.now = 70_000;
  counters.agentEvent();
  handler();
  assert.equal(samples.length, 1);
  assert.equal(samples[0].agentEvents, 1);
  assert.equal(samples[0].uptimeSec, 60);
  assert.equal(samples[0].runningTurns, 2);

  sampler.stop();
  assert.equal(cleared, 1);
  sampler.stop();
  assert.equal(cleared, 1, "stopping twice does not clear twice");
});

test("starting twice arms one interval, not two", () => {
  let armed = 0;
  const sampler = createHealthSampler({
    counters: createHealthCounters(),
    runningTurns: () => 0,
    appMetrics: () => [],
    log: () => undefined,
    setIntervalImpl: () => {
      armed += 1;
      return { unref() {} };
    },
    clearIntervalImpl: () => undefined,
  });
  sampler.start();
  sampler.start();
  assert.equal(armed, 1);
});
