/**
 * Hook that gathers every session-status signal from the store and reduces it
 * through the facade in `session-status-view.ts`. Sidebar renders from one
 * `SessionStatusView` per session instead of reassembling the state inline.
 *
 * Subagent counts start from `delegatingCountsFromTranscripts`, fed by the
 * authoritative `runningSessions` liveness signal (see isTurnLive), so opening
 * a session and marking its completion notification read can no longer flip
 * its row between "waiting for subagent" and "stopped". The sidecar
 * scheduler's live snapshots (`live-subagents-store`) are folded on top: they
 * stay valid after the parent turn ends, where the transcript mapper must
 * count leftover Task nodes as aborted, so a background delegation still shows
 * "N subagents" instead of silently dropping to idle.
 */
import { useEffect, useMemo } from "react";
import { headAsk } from "../../../lib/pending-asks";
import { useAppStore } from "../../../stores/app-store";
import {
  delegatingCountsFromTranscripts,
  mergeLiveDelegatingCounts,
  overlayActiveTranscript,
} from "../delegation/delegating-sessions";
import { useBackgroundSessions } from "../background-tasks/useBackgroundSessions";
import { useStalledSessions } from "../turn-liveness/useStalledSessions";
import { ensureLiveSubagentsSubscribed, useLiveSubagentsStore } from "../subagents/live-subagents-store";
import {
  deriveSessionStatusView,
  isTurnLive,
  type SessionStatusView,
} from "./session-status-view";

export type SessionStatusViews = ReadonlyMap<string, SessionStatusView>;

export function useSessionStatusViews(): SessionStatusViews {
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const selectingSessionId = useAppStore((s) => s.selectingSessionId);
  const runningSessions = useAppStore((s) => s.runningSessions);
  const sessionOutcomes = useAppStore((s) => s.sessionOutcomes);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const pendingAsks = useAppStore((s) => s.pendingAsks);
  const planningStates = useAppStore((s) => s.planningStates);
  const queuedPrompts = useAppStore((s) => s.queuedPrompts);
  const retained = useAppStore((s) => s.retainedTranscripts);
  const messages = useAppStore((s) => s.messages);
  const page = useAppStore((s) => s.page);
  const background = useBackgroundSessions();
  const stalled = useStalledSessions();
  const liveSubagents = useLiveSubagentsStore((s) => s.bySession);

  useEffect(() => {
    ensureLiveSubagentsSubscribed();
  }, []);

  return useMemo(() => {
    const transcripts = overlayActiveTranscript(retained, activeSessionId, messages);
    const delegating = mergeLiveDelegatingCounts(
      delegatingCountsFromTranscripts(
        transcripts,
        (sessionId) => isTurnLive(sessionId, runningSessions),
      ),
      liveSubagents,
    );
    const selectedId = selectingSessionId ?? activeSessionId;
    const views = new Map<string, SessionStatusView>();
    for (const session of sessions) {
      const id = session.id;
      const active = page === "chat" && selectedId === id;
      views.set(
        id,
        deriveSessionStatusView({
          running: Boolean(runningSessions[id]),
          selected: active,
          outcome: sessionOutcomes[id],
          hasPendingPermission: Boolean(pendingPermissions[id]?.length),
          hasPendingAsk: headAsk(pendingAsks, id) !== undefined,
          awaitingPlanApproval: planningStates[id] === "awaiting_approval",
          hasQueuedPrompts: (queuedPrompts[id]?.length ?? 0) > 0,
          background: background.has(id),
          delegating: delegating.has(id),
          stalled: stalled.has(id),
          activeSubagents: delegating.get(id) ?? 0,
        }),
      );
    }
    return views;
  }, [
    sessions,
    activeSessionId,
    selectingSessionId,
    runningSessions,
    sessionOutcomes,
    pendingPermissions,
    pendingAsks,
    planningStates,
    queuedPrompts,
    retained,
    messages,
    page,
    background,
    stalled,
    liveSubagents,
  ]);
}
