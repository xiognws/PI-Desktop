/**
 * Pure reduction from the host task registry to the sessions that have live
 * background work, plus a framework-free tracker that owns the subscription
 * lifecycle.
 *
 * Both halves are split from the React hook so tests can drive real timing —
 * first read, event-triggered re-read, concurrent coalescing, dispose — without
 * a DOM. The hook is then only the two-line adapter that binds this to state.
 */

import type { BackgroundTaskSummary } from "../../../lib/api";

/** Only these states mean work is still happening in a session. */
const LIVE_TASK_STATES = new Set<BackgroundTaskSummary["state"]>(["running"]);

/** session ids with at least one live background task. */
export type BackgroundSessionSet = ReadonlySet<string>;

export const EMPTY_BACKGROUND_SESSIONS: BackgroundSessionSet = new Set();

/** Reduce a task snapshot to the set of session ids with a running task. */
export function backgroundSessionsFromTasks(
  tasks: readonly BackgroundTaskSummary[],
): BackgroundSessionSet {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (LIVE_TASK_STATES.has(task.state) && task.sessionId) ids.add(task.sessionId);
  }
  // Return the shared empty set when nothing is live: a stable reference keeps
  // the sidebar hook from re-rendering on every host poll of an idle registry.
  return ids.size === 0 ? EMPTY_BACKGROUND_SESSIONS : ids;
}

/** What the tracker needs from the outside world. Injected so it can be tested. */
export interface BackgroundRegistryPort {
  /** Current snapshot of the host task registry. */
  list(): Promise<{ tasks: readonly BackgroundTaskSummary[] }>;
  /** Host tells us the registry changed; returns an unsubscribe function. */
  subscribe(onChange: () => void): () => void;
}

export interface BackgroundSessionTracker {
  /** Subscribe, then read immediately. Safe to call once per mount. */
  start(): void;
  /** Drop the subscription; no callback fires after this, even mid-flight. */
  dispose(): void;
  /** Latest published set. */
  current(): BackgroundSessionSet;
}

/**
 * Own the subscribe/re-read loop for the sidebar's background-session set.
 *
 * Rules that matter and are easy to get wrong:
 * - A change event arriving while a read is in flight coalesces into ONE
 *   follow-up read, never a parallel burst.
 * - `dispose()` wins over an in-flight read: its result is discarded.
 * - An identical set is not published again (reference equality keeps React
 *   from re-rendering every session row on each poll).
 * - A failed read degrades to "no background work" but leaves the loop alive
 *   for the next event; the task panel owns the user-facing error.
 */
export function createBackgroundSessionTracker(
  port: BackgroundRegistryPort,
  onChange: (next: BackgroundSessionSet) => void,
): BackgroundSessionTracker {
  let disposed = false;
  let inFlight = false;
  let queued = false;
  let current = EMPTY_BACKGROUND_SESSIONS;
  let unsubscribe: (() => void) | undefined;

  const sameContents = (a: BackgroundSessionSet, b: BackgroundSessionSet) => {
    if (a === b) return true;
    if (a.size !== b.size) return false;
    for (const id of a) if (!b.has(id)) return false;
    return true;
  };

  const publish = (next: BackgroundSessionSet) => {
    if (disposed || sameContents(next, current)) return;
    // Keep the new reference only when the contents actually changed, so an
    // idle registry never re-renders every session row on each poll.
    current = next;
    onChange(next);
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    try {
      publish(backgroundSessionsFromTasks((await port.list()).tasks));
    } catch {
      // Degrade silently; see the doc comment above.
    } finally {
      inFlight = false;
      if (queued && !disposed) {
        queued = false;
        void refresh();
      }
    }
  };

  return {
    start() {
      if (disposed || unsubscribe) return;
      unsubscribe = port.subscribe(() => void refresh());
      void refresh();
    },
    dispose() {
      disposed = true;
      queued = false;
      unsubscribe?.();
      unsubscribe = undefined;
    },
    current: () => current,
  };
}
