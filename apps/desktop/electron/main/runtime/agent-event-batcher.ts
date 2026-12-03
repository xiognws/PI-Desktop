/**
 * Coalesce the per-token agent events on their way to the renderer.
 *
 * A running turn emits one `message_update` per model token — around fifty a
 * second each — and `tool_update` repeats the same way. With six sessions
 * streaming at once that is some three hundred IPC messages a second, every one
 * of them serialized in main and re-processed in the renderer, while the agent
 * kernel itself sits under two percent CPU. The renderer already coalesces these
 * per animation frame; the cost this removes is everything before that — the
 * per-event `webContents.send`, its structured clone, and the renderer's
 * per-event list scan.
 *
 * Only events that repeat within one stream are held. Everything else is
 * delivered immediately, after flushing that session's pending update, so a
 * `message_end` can never overtake the last `message_update` it terminates and
 * a transcript can never render an older text than it already showed.
 */
import type { AgentEventEnvelope } from "@pi-workspace/shared";
import { mergeAgentEventEnvelopes } from "@pi-workspace/shared";

/** One frame is 16 ms; 50 ms keeps text well above a page's worth of updates. */
export const AGENT_STREAM_BATCH_MS = 50;

export type AgentEventBatcher = {
  /** Queue or deliver one envelope. */
  push(envelope: AgentEventEnvelope): void;
  /** Deliver everything queued now (teardown, tests). */
  flushAll(): void;
  /** Drop the timer and anything still queued. */
  dispose(): void;
  /** How many envelopes are waiting for the next window. */
  readonly pendingCount: number;
};

type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * The two event kinds that repeat once per token. `message_update` carries
 * cumulative text or a delta that `mergeAgentEventEnvelopes` concatenates;
 * `tool_update` carries the latest partial result, so the last one wins.
 */
export function isStreamedAgentEvent(payload: unknown): payload is AgentEventEnvelope {
  if (!payload || typeof payload !== "object") return false;
  const event = (payload as { event?: unknown }).event;
  if (!event || typeof event !== "object") return false;
  const type = (event as { type?: unknown }).type;
  return type === "message_update" || type === "tool_update";
}

/**
 * Identity of one stream: a message id keeps its own queue, a tool call its own.
 *
 * The session is part of the key because two sessions may stream at once and
 * their updates must never merge into each other.
 */
function streamKey(envelope: AgentEventEnvelope): string {
  const { event } = envelope;
  if (event.type === "message_update") return `${envelope.sessionId}:message:${event.message.id}`;
  if (event.type === "tool_update") return `${envelope.sessionId}:tool:${event.toolCallId}`;
  return `${envelope.sessionId}:other`;
}

export function createAgentEventBatcher(options: {
  readonly send: (envelope: AgentEventEnvelope) => void;
  readonly intervalMs?: number;
  readonly setTimeoutImpl?: (handler: () => void, ms: number) => TimerHandle;
  readonly clearTimeoutImpl?: (handle: TimerHandle) => void;
}): AgentEventBatcher {
  const intervalMs = options.intervalMs ?? AGENT_STREAM_BATCH_MS;
  const setTimer = options.setTimeoutImpl ?? ((handler, ms) => setTimeout(handler, ms));
  const clearTimer = options.clearTimeoutImpl ?? ((handle) => clearTimeout(handle));

  /** Insertion-ordered, so a flush keeps the order the streams arrived in. */
  const pending = new Map<string, AgentEventEnvelope>();
  let timer: TimerHandle | null = null;

  const flush = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (pending.size === 0) return;
    const queued = [...pending.values()];
    pending.clear();
    for (const envelope of queued) options.send(envelope);
  };

  const schedule = () => {
    if (timer !== null) return;
    timer = setTimer(flush, intervalMs);
    // A queued frame must not keep the application alive during quit.
    const handle = timer as { unref?: () => void };
    if (typeof handle.unref === "function") handle.unref();
  };

  return {
    push(envelope) {
      if (!isStreamedAgentEvent(envelope)) {
        // Order inside one session is the renderer's contract: whatever it has
        // already queued must land before the terminal event that follows it.
        if (pending.size > 0) flush();
        options.send(envelope);
        return;
      }
      const key = streamKey(envelope);
      const previous = pending.get(key);
      pending.set(
        key,
        previous === undefined ? envelope : mergeAgentEventEnvelopes(previous, envelope),
      );
      schedule();
    },
    flushAll: flush,
    dispose() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      pending.clear();
    },
    get pendingCount() {
      return pending.size;
    },
  };
}
