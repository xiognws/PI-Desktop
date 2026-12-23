/**
 * GLOBAL delegation view for the sidebar.
 *
 * Delegation has no host-level event: its state lives inside each session's
 * transcript. `retainedTranscripts` is the store's immutable cross-session
 * snapshot (updated by the transcript and event slices), so it is both the
 * subscribe point and the data source.
 *
 * A turn that has ended must not keep a stale `running` node lit, so the reducer is told
 * which sessions still have a live turn via the authoritative `runningSessions`
 * mirror, not via whether a completion notification has been read.
 */

import { useMemo } from "react";
import { useAppStore } from "../../../stores/app-store";
import { isTurnLive } from "../session-status/session-status-view";
import {
  type DelegatingSessionSet,
  EMPTY_DELEGATING_SESSIONS,
  delegatingSessionsFromTranscripts,
} from "./delegating-sessions";

/** Session ids whose transcript currently carries a running subagent. */
export function useDelegatingSessions(): DelegatingSessionSet {
  const retained = useAppStore((state) => state.retainedTranscripts);
  const runningSessions = useAppStore((state) => state.runningSessions);

  return useMemo(() => {
    if (Object.keys(retained).length === 0) return EMPTY_DELEGATING_SESSIONS;

    return delegatingSessionsFromTranscripts(
      retained,
      (sessionId) => isTurnLive(sessionId, runningSessions),
    );
  }, [retained, runningSessions]);
}
