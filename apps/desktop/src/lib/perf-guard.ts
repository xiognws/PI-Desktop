/**
 * Record the main-thread stalls a person actually feels.
 *
 * "Switching between pages stutters" has no single cause: it can be a React
 * remount, a large JSON read crossing IPC, a style/layout pass, or a garbage
 * collection on a heap holding dozens of transcripts. Guessing at one of them
 * costs a full packaging cycle and can easily fix the wrong one.
 *
 * The browser already measures this. A long task is any main-thread work over
 * 50 ms that blocks input and paint — exactly the stutter — and
 * `PerformanceObserver` reports every one with its attribution. Routing those
 * lines through `console` puts them in the diagnostics log, because main already
 * mirrors renderer warnings (`electron/main/renderer-console.ts`), so no second
 * IPC contract is needed.
 *
 * Only stalls are reported, so an idle or healthy session costs one observer.
 */

/** The part of a `longtask` entry this module reads. */
export type LongTaskEntry = {
  readonly duration: number;
  readonly startTime?: number;
  readonly name?: string;
  readonly attribution?: ReadonlyArray<{
    readonly name?: string;
    readonly containerType?: string;
    readonly containerSrc?: string;
    readonly containerId?: string;
  }>;
};

export type PerformanceObserverLike = {
  observe(options: { type: string; buffered?: boolean }): void;
  disconnect(): void;
};

export type PerfGuardOptions = {
  /** Report only stalls longer than this. 100 ms is where input visibly lags. */
  readonly thresholdMs?: number;
  readonly report?: (message: string) => void;
  /** Injected in tests; `window.PerformanceObserver` by default. */
  readonly observerFactory?: (
    callback: (entries: readonly LongTaskEntry[]) => void,
  ) => PerformanceObserverLike | null;
  readonly now?: () => number;
};

/** A stall is visible well before 200 ms; 100 ms keeps the log honest and small. */
export const LONG_TASK_REPORT_MS = 100;

function defaultObserverFactory(
  callback: (entries: readonly LongTaskEntry[]) => void,
): PerformanceObserverLike | null {
  if (typeof PerformanceObserver === "undefined") return null;
  try {
    const observer = new PerformanceObserver((list) => {
      callback(list.getEntries() as unknown as LongTaskEntry[]);
    });
    return observer as unknown as PerformanceObserverLike;
  } catch {
    return null;
  }
}

function describe(entry: LongTaskEntry): string {
  const attribution = entry.attribution?.[0];
  const where = attribution
    ? `${attribution.containerType ?? "unknown"}${attribution.name ? `/${attribution.name}` : ""}`
    : (entry.name ?? "unknown");
  const parts = [
    `[perf] longtask ${Math.round(entry.duration)}ms`,
    `where=${where}`,
  ];
  if (entry.startTime !== undefined) parts.push(`at=${Math.round(entry.startTime)}ms`);
  if (attribution?.containerId) parts.push(`container=${attribution.containerId}`);
  return parts.join(" ");
}

/**
 * Install the observer. Returns a disposer so a reload or a test can remove it.
 *
 * Reporting throws are swallowed: an observation must never become the failure
 * it is trying to explain.
 */
export function installPerfGuard(options: PerfGuardOptions = {}): () => void {
  const thresholdMs = options.thresholdMs ?? LONG_TASK_REPORT_MS;
  const report =
    options.report ??
    ((message: string) => {
      try {
        console.warn(message);
      } catch {
        // A torn-down frame can make `console` throw.
      }
    });
  const factory = options.observerFactory ?? defaultObserverFactory;
  const observer = factory((entries) => {
    for (const entry of entries) {
      if (!Number.isFinite(entry.duration) || entry.duration < thresholdMs) continue;
      try {
        report(describe(entry));
      } catch {
        // Reporting must never be the failure.
      }
    }
  });
  if (observer === null) return () => undefined;
  try {
    observer.observe({ type: "longtask", buffered: true });
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      observer.disconnect();
    } catch {
      // Already gone.
    }
  };
}
