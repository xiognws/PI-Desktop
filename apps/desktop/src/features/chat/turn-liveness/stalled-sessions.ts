/**
 * Pure reduction from per-session activity to the sessions whose live turn has
 * gone quiet, plus a framework-free tracker that owns the timer/subscription.
 *
 * A turn is `stalled` when it is still authoritatively running but no agent
 * event has arrived for the watchdog window. This mirrors the main process's
 * `TURN_SILENCE_PROBE_AFTER_MS`: the renderer sees the same relayed event stream
 * (`api.onAgentEvent`), so a session with no event for that long is exactly the
 * one the main watchdog is about to probe. We do NOT settle anything here —
 * the dot only reflects observed silence; the main watchdog still owns liveness.
 *
 * Split from the React hook so the timing rules (first-sight baseline, event
 * resets the clock, dispose is final, identical sets not republished) can be
 * driven by tests with an injected clock, without a DOM.
 */

/** Aligned with `TURN_SILENCE_PROBE_AFTER_MS` in the main-process watchdog. */
export const STALL_AFTER_MS = 90_000;

/** How often the tracker re-checks the running sessions. */
export const STALL_CHECK_INTERVAL_MS = 5_000;

/** Session ids whose live turn has been silent past the window. */
export type StalledSessionSet = ReadonlySet<string>;

export const EMPTY_STALLED_SESSIONS: StalledSessionSet = new Set();

/**
 * Reduce activity + running state + now to the stalled set.
 *
 * - `lastEventAt` is ms since the session's last relayed agent event.
 * - A running session we have never seen an event for is NOT stalled: it gets a
 *   baseline on first sight (matching the watchdog's "adopted after restart"
 *   rule) and is judged on the next check.
 * - A session that is no longer running is never stalled, whatever its clock.
 */
export function stalledSessionsFromActivity({
  lastEventAt,
  running,
  now,
  afterMs = STALL_AFTER_MS,
}: {
  lastEventAt: ReadonlyMap<string, number>;
  running: ReadonlySet<string>;
  now: number;
  afterMs?: number;
}): StalledSessionSet {
  const ids = new Set<string>();
  for (const sessionId of running) {
    const last = lastEventAt.get(sessionId);
    if (last === undefined) continue;
    if (now - last >= afterMs) ids.add(sessionId);
  }
  return ids.size === 0 ? EMPTY_STALLED_SESSIONS : ids;
}

/** What the tracker needs from the outside world, injected for tests. */
export interface StallPort {
  /** Subscribe to relayed agent events; callback carries the session id. */
  subscribe(onEvent: (sessionId: string) => void): () => void;
  /** Snapshot of session ids whose turn is currently running. */
  runningSessions(): ReadonlySet<string>;
  /** Monotonic-ish clock in ms. */
  now(): number;
  /** How often to re-evaluate. Defaults to 5 s. */
  intervalMs?: number;
  /** Silence window. Defaults to 90 s. */
  afterMs?: number;
}

export interface StalledSessionTracker {
  start(): void;
  dispose(): void;
  current(): StalledSessionSet;
}

/**
 * Own the event clock and the periodic re-check for the sidebar's stalled set.
 *
 * - A relayed event resets that session's silence clock.
 * - A session seen running with no clock entry gets a baseline and is skipped
 *   this pass; only later passes can call it stalled.
 * - A session that stops running is forgotten, so a new turn starts clean.
 * - `dispose()` is final: no timer tick or event can publish afterwards.
 * - An identical set is not published again (stable reference keeps idle rows
 *   from re-rendering every 5 s).
 */
export function createStalledSessionTracker(
  port: StallPort,
  onChange: (next: StalledSessionSet) => void,
): StalledSessionTracker {
  const lastEventAt = new Map<string, number>();
  let current = EMPTY_STALLED_SESSIONS;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;

  const sameContents = (a: StalledSessionSet, b: StalledSessionSet): boolean => {
    if (a === b) return true;
    if (a.size !== b.size) return false;
    for (const id of a) if (!b.has(id)) return false;
    return true;
  };

  const publish = (next: StalledSessionSet): void => {
    if (disposed || sameContents(next, current)) return;
    current = next;
    onChange(next);
  };

  const check = (): void => {
    if (disposed) return;
    const now = port.now();
    const running = port.runningSessions();
    // Baseline sessions we have never observed; drop ones no longer running.
    for (const id of running) {
      if (!lastEventAt.has(id)) lastEventAt.set(id, now);
    }
    for (const id of lastEventAt.keys()) {
      if (!running.has(id)) lastEventAt.delete(id);
    }
    publish(stalledSessionsFromActivity({ lastEventAt, running, now, afterMs: port.afterMs }));
  };

  return {
    start() {
      if (disposed || unsubscribe) return;
      unsubscribe = port.subscribe((sessionId) => {
        if (disposed) return;
        lastEventAt.set(sessionId, port.now());
      });
      check();
      timer = setInterval(check, port.intervalMs ?? STALL_CHECK_INTERVAL_MS);
      timer.unref?.();
    },
    dispose() {
      disposed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    },
    current: () => current,
  };
}
