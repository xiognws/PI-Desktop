/**
 * GLOBAL background-session set for the sidebar's status dots.
 *
 * `useBackgroundTasks` already polls `api.backgroundTasksList()` and watches
 * `onBackgroundTasksChanged`, but its `allTasks` is renderer-local state scoped
 * to one chat view — the sidebar cannot reach it. This hook is the sidebar's
 * read of the SAME host registry: subscribe to the same event, pull the same
 * list, and reduce it to the set of session ids with a live task.
 *
 * It deliberately exposes no visibility/dock/badge state: those are view
 * concerns of the chat-bar, not of a session's activity status. Keeping the
 * two reads of the registry separate is what lets the sidebar ask "is anything
 * running in this session?" without dragging the whole task panel along.
 *
 * All the interesting timing lives in `createBackgroundSessionTracker`; this is
 * only the React binding, which is why the behaviour is testable without a DOM.
 */

import { useEffect, useState } from "react";

import { api } from "../../../lib/api";
import {
  type BackgroundSessionSet,
  EMPTY_BACKGROUND_SESSIONS,
  createBackgroundSessionTracker,
} from "./background-sessions";

/**
 * Subscribe to the host task registry for the whole window.
 * Returns a stable empty set until the first read resolves, and re-reads on
 * every host change event (the event itself carries only a version number).
 */
export function useBackgroundSessions(): BackgroundSessionSet {
  const [sessions, setSessions] = useState<BackgroundSessionSet>(EMPTY_BACKGROUND_SESSIONS);

  useEffect(() => {
    const tracker = createBackgroundSessionTracker(
      {
        list: () => api.backgroundTasksList(),
        subscribe: (onChange) => api.onBackgroundTasksChanged(() => onChange()),
      },
      setSessions,
    );
    tracker.start();
    return () => tracker.dispose();
  }, []);

  return sessions;
}
