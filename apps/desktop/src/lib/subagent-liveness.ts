/**
 * Liveness of a subagent's tool work, derived from the only place it is
 * actually observable: the child rows themselves.
 *
 * The delegation registry settles a worker to `aborted` the moment the parent
 * turn is cancelled, but a tool call that worker already started can keep
 * running (skill: "a stopped turn does not stop already-dispatched workers").
 * Neither the registry nor the persisted JSONL says so — the registry only
 * knows the agent loop ended, and the persisted rows are written with their
 * terminal status. The in-memory transcript is the single truth: a child tool
 * row with `toolStatus === "running"` and no matching `tool_end` is still
 * doing work.
 *
 * Pure on purpose, so the whole signal → count chain is testable without a
 * renderer, a store, or a running kernel.
 */

import type { UiMessage } from "@pi-desktop/shared";

/**
 * Which status word a topology card shows when its worker was aborted but a
 * tool it already started is still running. The honest answer keeps `aborted`
 * (the agent loop really did end) and adds the still-running tool count;
 * pretending it is `running` would lie about the worker's registry state.
 */
export function subagentStatusWord(input: {
  outcome: string;
  agentName?: string;
  liveAgents: ReadonlyMap<string, number>;
}): { key: string; values?: Record<string, number> } {
  const { outcome, agentName, liveAgents } = input;
  const live = agentName ? liveAgents.get(agentName) ?? 0 : 0;
  if (outcome === "aborted" && live > 0) {
    return {
      key: "chat.subagentStatus.abortedWithWork",
      values: { count: live },
    };
  }
  return { key: `chat.subagentStatus.${outcome}` };
}

/** Count of still-running tool calls attributed to one subagent definition. */
export type LiveSubagentAgents = ReadonlyMap<string, number>;

/** Shared empty reference: an idle session must not re-render on each poll. */
export const EMPTY_LIVE_SUBAGENT_AGENTS: LiveSubagentAgents = new Map();

const RUNNING = "running";

/**
 * Count in-flight tool calls per subagent name across all sessions.
 *
 * A later row with the same `toolCallId` and a terminal `toolStatus` closes
 * the earlier `running` one, so a stale start frame cannot keep the count lit.
 * Rows with no `agentName` belong to the parent and are ignored; rows with no
 * `toolCallId` cannot be paired and are counted while `running` (they are the
 * shape a just-started call has before its id lands).
 */
export function liveSubagentAgentCounts(
  transcripts: Readonly<Record<string, readonly UiMessage[]>>,
): LiveSubagentAgents {
  // A call id is unique across the session, so `name::callId` keys a worker's
  // in-flight tool. Last write wins: any terminal status closes the start,
  // even when the refreshed row arrives in a later transcript window.
  const byWorkerAndCall = new Map<string, boolean>();

  for (const messages of Object.values(transcripts)) {
    for (const message of messages) {
      if (message.role !== "tool" || !message.agentName || !message.toolStatus) {
        continue;
      }
      const key = message.toolCallId
        ? `${message.agentName}::${message.toolCallId}`
        : `${message.agentName}::@unnamed:${message.id}`;
      byWorkerAndCall.set(key, message.toolStatus === RUNNING);
    }
  }

  const counts = new Map<string, number>();
  for (const [key, running] of byWorkerAndCall) {
    if (!running) continue;
    const name = key.slice(0, key.indexOf("::"));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts.size === 0 ? EMPTY_LIVE_SUBAGENT_AGENTS : counts;
}
