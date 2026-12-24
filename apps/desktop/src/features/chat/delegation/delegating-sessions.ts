/**
 * Pure reduction from session transcripts to the sessions that currently have
 * a live subagent delegation.
 *
 * Delegation state has no host-level registry: it is carried inside each
 * session's transcript as Task/TaskWait/TaskList/TaskStop tool rows. The
 * sidebar needs a cross-session view, so it reads the shared runtime transcript
 * cache through this reducer instead of the current turn's activity list.
 *
 * Kept free of React and store imports so it can be tested with synthetic
 * transcripts, the same way background sessions are.
 */

import type { SubagentLiveSummary, UiMessage } from "@pi-desktop/shared";

import { isSubagentRunning } from "../../../lib/subagent-live";
import { liveSubagentAgentCounts } from "../../../lib/subagent-liveness";
import { collectDelegationStatuses } from "../../../lib/subagent-topology";

export type DelegatingSessionSet = ReadonlySet<string>;

/** Sessions mapped to their count of still-running subagents. */
export type DelegatingSessionCounts = ReadonlyMap<string, number>;

/** Shared empty references so an idle sidebar does not re-render on each poll. */
export const EMPTY_DELEGATING_SESSIONS: DelegatingSessionSet = new Set();
export const EMPTY_DELEGATING_COUNTS: DelegatingSessionCounts = new Map();

/**
 * The single reduction both reads of delegation state come from: session id →
 * number of subagents still reporting `running`. Keeping one pass means the
 * dot's "is delegating" and the label's "how many" can never disagree.
 */
function runningSubagentsBySession(
  transcripts: Readonly<Record<string, readonly UiMessage[]>>,
  isTurnLive?: (sessionId: string) => boolean,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [sessionId, messages] of Object.entries(transcripts)) {
    const items = messages
      .filter((message) => message.role === "tool")
      .map((message) => ({ kind: "tool" as const, message }));
    if (items.length === 0) continue;

    // A turn that has ended has its leftover `running` nodes reconstructed as
    // `aborted` by the topology mapper; never paint those as live delegations.
    const live = isTurnLive ? isTurnLive(sessionId) : undefined;
    const statuses = collectDelegationStatuses(
      items,
      live === undefined ? undefined : { turnLive: live },
    );
    let running = 0;
    for (const outcome of statuses.values()) {
      if (outcome === "running") running += 1;
    }
    if (running === 0) continue;

    // A worker that died on an abnormal exit leaves its Task row `running`
    // (no `completedAt`) while every tool row it dispatched is already
    // terminal. The tool rows are the only liveness truth — see
    // subagent-liveness.ts. When this session has worker rows and none of them
    // is running, the Task snapshot is stale; a fresh dispatch with no worker
    // row yet still trusts the Task declaration.
    const hasWorkerRows = messages.some(
      (message) => message.role === "tool" && Boolean(message.agentName),
    );
    if (hasWorkerRows && liveSubagentAgentCounts({ [sessionId]: messages }).size === 0) {
      continue;
    }
    counts.set(sessionId, running);
  }
  return counts;
}

/**
 * The active session's rows are rebuilt from the kernel on switch, while its
 * retained copy can be a stale snapshot of the same session. A Task that ended
 * abnormally keeps `status:"running"` with no `completedAt` in that snapshot,
 * so reading the retained copy alone leaves a "N subagents" badge lit after
 * the session comes back. Override the retained entry with the live rows.
 *
 * Same rule as `useLiveSubagentAgents`: one running tool must not be counted
 * twice, and the authoritative copy is the one the transcript is showing.
 */
export function overlayActiveTranscript(
  retained: Readonly<Record<string, readonly UiMessage[]>>,
  activeSessionId: string | undefined,
  messages: readonly UiMessage[] | undefined,
): Readonly<Record<string, readonly UiMessage[]>> {
  if (!activeSessionId || !messages || messages.length === 0) return retained;
  if (retained[activeSessionId] === messages) return retained;
  return { ...retained, [activeSessionId]: messages };
}

/** Sessions with at least one subagent still reporting `running`. */
export function delegatingSessionsFromTranscripts(
  transcripts: Readonly<Record<string, readonly UiMessage[]>>,
  isTurnLive?: (sessionId: string) => boolean,
): DelegatingSessionSet {
  const counts = runningSubagentsBySession(transcripts, isTurnLive);
  if (counts.size === 0) return EMPTY_DELEGATING_SESSIONS;
  return new Set(counts.keys());
}

/**
 * How many subagents are still running per session — the `activeSubagents`
 * input the trailing status label needs to say "2 subagents" instead of
 * collapsing every delegation into the same "working" word.
 */
export function delegatingCountsFromTranscripts(
  transcripts: Readonly<Record<string, readonly UiMessage[]>>,
  isTurnLive?: (sessionId: string) => boolean,
): DelegatingSessionCounts {
  const counts = runningSubagentsBySession(transcripts, isTurnLive);
  return counts.size === 0 ? EMPTY_DELEGATING_COUNTS : counts;
}

/** Running subagents in one scheduler snapshot. */
export function runningSubagentCount(
  subagents: readonly SubagentLiveSummary[],
): number {
  let running = 0;
  for (const item of subagents) {
    if (isSubagentRunning(item)) running += 1;
  }
  return running;
}

/**
 * Fold the sidecar scheduler's live snapshots into the transcript-derived
 * counts. The scheduler registry is the runtime's own liveness truth, so it
 * stays valid after the parent turn ends — exactly the window where the
 * transcript mapper must reconstruct leftover `running` Task nodes as
 * `aborted` (turnLive=false) and would otherwise report zero. The transcript
 * pass keeps covering sessions the renderer has not received a snapshot for
 * yet, so a session whose store entry is simply absent is never downgraded.
 */
export function mergeLiveDelegatingCounts(
  transcriptCounts: DelegatingSessionCounts,
  liveBySession: Readonly<Record<string, readonly SubagentLiveSummary[]>>,
): DelegatingSessionCounts {
  let merged: Map<string, number> | undefined;
  for (const [sessionId, subagents] of Object.entries(liveBySession)) {
    const live = runningSubagentCount(subagents);
    const fromTranscript = transcriptCounts.get(sessionId) ?? 0;
    if (live > fromTranscript) {
      merged ??= new Map(transcriptCounts);
      merged.set(sessionId, live);
    }
  }
  if (!merged) return transcriptCounts;
  return merged.size === 0 ? EMPTY_DELEGATING_COUNTS : merged;
}
