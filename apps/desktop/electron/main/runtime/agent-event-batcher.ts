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
 * Two windows, because only one session is on screen. The session the user is
 * reading gets a frame-sized window so its text still flows; every other session
 * gets a slower one, because nobody is watching it and its transcript is being
 * cached rather than drawn.
 *
 * Only events that repeat within one stream are held. Everything else is
 * delivered immediately, after flushing that session's pending update, so a
 * `message_end` can never overtake the last `message_update` it terminates and
 * a transcript can never render an older text than it already showed.
 */
import type { AgentEventEnvelope } from "@pi-workspace/shared";
import { mergeAgentEventEnvelopes } from "@pi-workspace/shared";

/** The focused session's window: three frames, indistinguishable from a stream. */
export const AGENT_STREAM_BATCH_MS = 50;
/** Every other session: still live, but nobody is reading it token by token. */
export const AGENT_STREAM_BACKGROUND_MS = 200;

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

type Queued = { readonly envelope: AgentEventEnvelope; readonly queuedAt: number };

export function createAgentEventBatcher(options: {
  readonly send: (envelope: AgentEventEnvelope) => void;
  /** The session the user is looking at; absent means every session is background. */
  readonly focusedSessionId?: () => string | null;
  readonly intervalMs?: number;
  readonly backgroundIntervalMs?: number;
  readonly now?: () => number;
  readonly setTimeoutImpl?: (handler: () => void, ms: number) => TimerHandle;
  readonly clearTimeoutImpl?: (handle: TimerHandle) => void;
}): AgentEventBatcher {
  const focusedMs = options.intervalMs ?? AGENT_STREAM_BATCH_MS;
  const backgroundMs = options.backgroundIntervalMs ?? AGENT_STREAM_BACKGROUND_MS;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimeoutImpl ?? ((handler, ms) => setTimeout(handler, ms));
  const clearTimer = options.clearTimeoutImpl ?? ((handle) => clearTimeout(handle));

  /** Insertion-ordered, so a flush keeps the order the streams arrived in. */
  let pending = new Map<string, Queued>();
  let timer: TimerHandle | null = null;

  const windowFor = (sessionId: string): number =>
    options.focusedSessionId?.() === sessionId ? focusedMs : backgroundMs;

  const cancelTimer = () => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };

  /**
   * Deliver what has come due and keep the rest.
   *
   * `force` is a teardown, an explicit flush, or a non-streamed event: deliver
   * everything queued, in order. A terminal event needs that — one extra send is
   * cheaper than a `message_end` overtaking its own update.
   */
  const drain = (force: boolean) => {
    cancelTimer();
    if (pending.size === 0) return;
    const at = now();
    const due: AgentEventEnvelope[] = [];
    const kept = new Map<string, Queued>();
    for (const [key, entry] of pending) {
      if (force || at >= entry.queuedAt + windowFor(entry.envelope.sessionId)) {
        due.push(entry.envelope);
      } else {
        kept.set(key, entry);
      }
    }
    pending = kept;
    for (const envelope of due) options.send(envelope);
    if (pending.size > 0) schedule();
  };

  /** Arm one timer for the earliest deadline among everything queued. */
  const schedule = () => {
    cancelTimer();
    if (pending.size === 0) return;
    const at = now();
    let soonest = Number.POSITIVE_INFINITY;
    for (const entry of pending.values()) {
      const deadline = entry.queuedAt + windowFor(entry.envelope.sessionId);
      if (deadline < soonest) soonest = deadline;
    }
    timer = setTimer(() => drain(false), Math.max(0, soonest - at));
    // A queued frame must not keep the application alive during quit.
    const handle = timer as { unref?: () => void };
    if (typeof handle.unref === "function") handle.unref();
  };

  return {
    push(envelope) {
      if (!isStreamedAgentEvent(envelope)) {
        // Order inside one session is the renderer's contract: whatever it has
        // already queued must land before the terminal event that follows it.
        if (pending.size > 0) drain(true);
        options.send(envelope);
        return;
      }
      const key = streamKey(envelope);
      const previous = pending.get(key);
      pending.set(key, {
        envelope:
          previous === undefined
            ? envelope
            : mergeAgentEventEnvelopes(previous.envelope, envelope),
        // A merged entry keeps its original deadline: the first token of a burst
        // decides when the burst is due, so a continuous stream still refreshes
        // at the window's rate instead of being pushed back by every token.
        queuedAt: previous === undefined ? now() : previous.queuedAt,
      });
      schedule();
    },
    flushAll() {
      drain(true);
    },
    dispose() {
      cancelTimer();
      pending.clear();
    },
    get pendingCount() {
      return pending.size;
    },
  };
}
