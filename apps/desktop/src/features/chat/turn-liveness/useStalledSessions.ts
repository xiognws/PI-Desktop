/**
 * GLOBAL stalled-session set for the sidebar's status dots.
 *
 * The main process owns turn liveness (turn-watchdog probes the sidecar and
 * settles a disowned turn), but it never publishes its silence clock to the
 * renderer. The renderer receives the SAME relayed agent-event stream via
 * `api.onAgentEvent`, so this hook can observe silence with the same threshold
 * and paint "running but gone quiet" without touching main-process liveness.
 *
 * This is deliberately a UI signal, not an adjudicator: it never settles a
 * turn. When the watchdog settles one, `runningSessions` flips false and the
 * tracker forgets it, so a stale stalled dot cannot outlive the turn.
 *
 * All timing lives in `createStalledSessionTracker`; this is the React binding.
 */

import { useEffect, useState } from "react";

import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";
import {
  type StalledSessionSet,
  EMPTY_STALLED_SESSIONS,
  createStalledSessionTracker,
} from "./stalled-sessions";

/** Session ids whose live turn has gone quiet past the watchdog window. */
export function useStalledSessions(): StalledSessionSet {
  const [sessions, setSessions] = useState<StalledSessionSet>(EMPTY_STALLED_SESSIONS);

  useEffect(() => {
    const tracker = createStalledSessionTracker(
      {
        subscribe: (onEvent) =>
          api.onAgentEvent((event) => {
            if (event.sessionId) onEvent(event.sessionId);
          }),
        runningSessions: () => {
          const flags = useAppStore.getState().runningSessions;
          const ids = new Set<string>();
          for (const [id, running] of Object.entries(flags)) {
            if (running) ids.add(id);
          }
          return ids;
        },
        now: () => Date.now(),
      },
      setSessions,
    );
    tracker.start();
    return () => tracker.dispose();
  }, []);

  return sessions;
}
