/**
 * GLOBAL count of live subagents per session, for the sidebar's trailing
 * status label.
 *
 * The dot only needs a Set ("is anything delegated?"), but the word after the
 * title needs the number ("2 subagents") exactly as the Hermes desktop client
 * does. Both read the same transcript snapshot through the same pure reducer,
 * so the mark and the word cannot report different states for one row.
 */

import { useMemo } from "react";
import { useAppStore } from "../../../stores/app-store";
import { isTurnLive } from "../session-status/session-status-view";
import {
  type DelegatingSessionCounts,
  EMPTY_DELEGATING_COUNTS,
  delegatingCountsFromTranscripts,
} from "./delegating-sessions";

/** Session id → number of subagents currently reporting `running`. */
export function useDelegatingCounts(): DelegatingSessionCounts {
  const retained = useAppStore((state) => state.retainedTranscripts);
  const runningSessions = useAppStore((state) => state.runningSessions);

  return useMemo(() => {
    if (Object.keys(retained).length === 0) return EMPTY_DELEGATING_COUNTS;

    return delegatingCountsFromTranscripts(
      retained,
      (sessionId) => isTurnLive(sessionId, runningSessions),
    );
  }, [retained, runningSessions]);
}
