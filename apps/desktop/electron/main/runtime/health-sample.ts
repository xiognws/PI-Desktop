/**
 * A periodic, content-free health sample.
 *
 * A run that disappears leaves almost nothing behind: `TerminateProcess` skips
 * the quit path, so there is no exit reason, no dump, and no log line — the only
 * trace is the 15-second run-marker heartbeat going quiet. That heartbeat can
 * timestamp the death but says nothing about what the process looked like when
 * it died.
 *
 * This sample is that missing half: memory and CPU per process, how many turns
 * are live, and how fast agent events were being pushed to the renderer. It
 * carries counters and sizes only — no message text, no paths, no prompts.
 */
/**
 * The slice of Electron's `ProcessMetric` this sample reads. Declared here so
 * the module carries no `electron` import: a sample that can only be built
 * inside a running app cannot be tested, and this is the code that has to be
 * right about what a dying process looked like.
 */
export type HealthProcessMetric = {
  readonly pid: number;
  readonly type: string;
  readonly memory?: { readonly workingSetSize?: number };
  readonly cpu?: { readonly percentCPUUsage?: number };
};

export type HealthSample = {
  uptimeSec: number;
  rssMb: number;
  heapUsedMb: number;
  runningTurns: number;
  agentEvents: number;
  streamEvents: number;
  agentEventsPerSec: number;
  processes: Array<{ pid: number; type: string; memoryMb: number; cpuPercent: number }>;
};

/** Counters the event path bumps; the sampler drains them on every sample. */
export type HealthCounters = {
  agentEvent(): void;
  streamEvent(): void;
  /** Events seen since the previous drain, and clears them. */
  drain(): { agentEvents: number; streamEvents: number };
};

export function createHealthCounters(): HealthCounters {
  let agentEvents = 0;
  let streamEvents = 0;
  return {
    agentEvent() {
      agentEvents += 1;
    },
    streamEvent() {
      streamEvents += 1;
    },
    drain() {
      const drained = { agentEvents, streamEvents };
      agentEvents = 0;
      streamEvents = 0;
      return drained;
    },
  };
}

const MB = 1024 * 1024;

/**
 * Read the current state.
 *
 * `app.getAppMetrics()` is Electron's own per-process view (main, every
 * renderer, GPU, utility) and is synchronous, so a sample costs no IPC. Memory
 * is reported in kilobytes there, unlike `process.memoryUsage()`.
 */
export function readHealthSample(input: {
  readonly startedAtMs: number;
  readonly nowMs: number;
  readonly runningTurns: number;
  readonly drained: { agentEvents: number; streamEvents: number };
  readonly elapsedSec: number;
  readonly appMetrics: readonly HealthProcessMetric[];
}): HealthSample {
  const usage = process.memoryUsage();
  const metrics = input.appMetrics;
  const perSec = (count: number) => (input.elapsedSec > 0 ? count / input.elapsedSec : 0);
  return {
    uptimeSec: Math.round((input.nowMs - input.startedAtMs) / 1000),
    rssMb: Math.round(usage.rss / MB),
    heapUsedMb: Math.round(usage.heapUsed / MB),
    runningTurns: input.runningTurns,
    agentEvents: input.drained.agentEvents,
    streamEvents: input.drained.streamEvents,
    agentEventsPerSec: Math.round(perSec(input.drained.agentEvents) * 10) / 10,
    processes: metrics.map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      memoryMb: Math.round((metric.memory?.workingSetSize ?? 0) / 1024),
      cpuPercent: Math.round((metric.cpu?.percentCPUUsage ?? 0) * 10) / 10,
    })),
  };
}

export type HealthSampler = {
  start(): void;
  stop(): void;
  /** Take one sample now (tests, and the first sample after start). */
  sampleNow(): void;
};

/**
 * Sample on a fixed interval. The timer is `unref`d: observation must never be
 * the reason the process stays alive.
 */
export function createHealthSampler(options: {
  readonly counters: HealthCounters;
  readonly runningTurns: () => number;
  readonly appMetrics: () => readonly HealthProcessMetric[];
  readonly log: (sample: HealthSample) => void;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly setIntervalImpl?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearIntervalImpl?: (handle: ReturnType<typeof setInterval>) => void;
}): HealthSampler {
  const intervalMs = options.intervalMs ?? 60_000;
  const now = options.now ?? Date.now;
  const setTimer = options.setIntervalImpl ?? ((handler, ms) => setInterval(handler, ms));
  const clearTimer = options.clearIntervalImpl ?? ((handle) => clearInterval(handle));
  const startedAtMs = now();
  let previousMs = startedAtMs;
  let timer: ReturnType<typeof setInterval> | null = null;

  const sample = () => {
    const at = now();
    const elapsedSec = (at - previousMs) / 1000;
    previousMs = at;
    options.log(
      readHealthSample({
        startedAtMs,
        nowMs: at,
        runningTurns: options.runningTurns(),
        drained: options.counters.drain(),
        elapsedSec,
        appMetrics: options.appMetrics(),
      }),
    );
  };

  return {
    start() {
      if (timer !== null) return;
      timer = setTimer(sample, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer === null) return;
      clearTimer(timer);
      timer = null;
    },
    sampleNow: sample,
  };
}
