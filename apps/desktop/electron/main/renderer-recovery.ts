export type RendererGoneDetails = Readonly<{
  reason: string;
  exitCode: number;
}>;

export type RendererRecoveryDependencies = Readonly<{
  isCurrentWindow: boolean;
  quitting: boolean;
  windowCloseAccepted: boolean;
  windowDestroyed: boolean;
  webContentsDestroyed: boolean;
  reload: () => void;
  log: (
    details: RendererGoneDetails,
    reloaded: boolean,
    breaker?: RendererCrashBreaker,
  ) => void;
  /** Fired once per trip: a startup loop (#2595) or a slow crash loop. */
  onCrashLoopDetected?: () => void;
}>;

/** Which guard tripped, so a caller can log why it escalated. */
export type RendererCrashBreaker = "startup-loop" | "frequent-crashes";

/**
 * Minimum milliseconds between automatic reloads. A renderer that crashes
 * again within this window is still reloaded, but the reload is delayed so
 * the process is not spinning in a tight crash loop.
 */
const CRASH_COOLDOWN_MS = 2_000;

/**
 * Consecutive crashes without a single successful load before recovery
 * gives up on reloading: a renderer that dies deterministically at startup
 * (issue #2595) makes every reload futile, and the 2s cooldown alone just
 * turns the crash into a visible infinite loop. The caller decides what a trip means (GPU-fallback relaunch, then
 * a dialog); the counter resets on every successful load.
 */
const CRASH_LOOP_THRESHOLD = 5;
/**
 * Crashes minutes apart, each recovered by a successful reload, never reach
 * CRASH_LOOP_THRESHOLD: `noteRendererLoaded` clears the streak after every
 * restart, so the guard above stays silent for a whole session while the user
 * watches the app die every few minutes. This window counts those slow
 * crashes instead of reloads — FREQUENT_CRASH_THRESHOLD crashes within
 * FREQUENT_CRASH_WINDOW_MS trip the same escalation. Only the first crash of
 * a streak is counted, so a deterministic startup loop stays described by
 * CRASH_LOOP_THRESHOLD alone and can never trip both guards for one crash.
 */
export const FREQUENT_CRASH_WINDOW_MS = 30 * 60_000;
export const FREQUENT_CRASH_THRESHOLD = 3;
/** Bounded history: the window never needs more entries than the trip. */
const MAX_TRACKED_CRASHES = 16;

/** Tracks the last reload timestamp per recovery call site. */
let lastReloadTimestamp = 0;

let consecutiveCrashesWithoutLoad = 0;
let crashLoopReported = false;
/** First crash of each streak inside the frequent-crash window. */
let crashTimestamps: number[] = [];
/** Latched until a whole window passes with no crash: one trip per window. */
let frequentCrashReported = false;

/**
 * Reset internal cooldown state. Exposed exclusively for deterministic tests;
 * production code must never call this.
 */
export function _resetCooldownForTest(): void {
  lastReloadTimestamp = 0;
  consecutiveCrashesWithoutLoad = 0;
  crashLoopReported = false;
  crashTimestamps = [];
  frequentCrashReported = false;
}

/**
 * A renderer finished loading: the crash streak restarts from zero, and a
 * breaker that tripped for an earlier renderer re-arms for this one. The
 * frequent-crash window deliberately survives this call — clearing it here is
 * exactly what let a renderer that reloads fine and crashes again minutes
 * later go unnoticed — and only a window with no crash at all re-arms it.
 */
export function noteRendererLoaded(): void {
  consecutiveCrashesWithoutLoad = 0;
  crashLoopReported = false;
}

/** Reload an unexpectedly exited renderer while its owning app window is live. */
export function recoverRendererAfterGone(
  details: RendererGoneDetails,
  dependencies: RendererRecoveryDependencies,
): boolean {
  const shouldReload =
    details.reason !== "clean-exit" &&
    dependencies.isCurrentWindow &&
    !dependencies.quitting &&
    !dependencies.windowCloseAccepted &&
    !dependencies.windowDestroyed &&
    !dependencies.webContentsDestroyed;

  if (!shouldReload) {
    dependencies.log(details, false);
    return false;
  }

  consecutiveCrashesWithoutLoad += 1;
  const now = Date.now();

  // Only the first crash of a streak proves the previous renderer had come
  // back up, so a deterministic startup loop is never counted twice here.
  crashTimestamps = crashTimestamps.filter(
    (at) => now - at < FREQUENT_CRASH_WINDOW_MS,
  );
  if (crashTimestamps.length === 0) frequentCrashReported = false;
  if (consecutiveCrashesWithoutLoad === 1) {
    crashTimestamps.push(now);
    if (crashTimestamps.length > MAX_TRACKED_CRASHES) {
      crashTimestamps = crashTimestamps.slice(-MAX_TRACKED_CRASHES);
    }
  }

  const startupTripped =
    consecutiveCrashesWithoutLoad >= CRASH_LOOP_THRESHOLD && !crashLoopReported;
  if (startupTripped) crashLoopReported = true;
  const frequentTripped =
    crashTimestamps.length >= FREQUENT_CRASH_THRESHOLD && !frequentCrashReported;
  if (frequentTripped) frequentCrashReported = true;
  let breaker: RendererCrashBreaker | undefined;
  if (startupTripped) breaker = "startup-loop";
  else if (frequentTripped) breaker = "frequent-crashes";
  // Only a startup loop stops reloading: that renderer never loads, so every
  // further reload is futile. A slow loop reloads fine, and the user needs the
  // window back while the caller's escalation runs.
  const reloaded = !crashLoopReported;

  dependencies.log(details, reloaded, breaker);
  if (startupTripped || frequentTripped) dependencies.onCrashLoopDetected?.();
  if (!reloaded) return false;

  const elapsed = now - lastReloadTimestamp;
  lastReloadTimestamp = now;

  if (elapsed < CRASH_COOLDOWN_MS) {
    // Delay the reload to avoid a tight crash loop. The timer is short
    // enough that the user sees a brief blank rather than a frozen app.
    setTimeout(() => dependencies.reload(), CRASH_COOLDOWN_MS - elapsed);
  } else {
    dependencies.reload();
  }

  return true;
}
