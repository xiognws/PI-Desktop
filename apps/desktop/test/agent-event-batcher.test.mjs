/**
 * Per-token agent events are coalesced on the way to the renderer.
 *
 * A running turn emits one `message_update` per token; six sessions streaming at
 * once is roughly three hundred IPC messages a second, each one a structured
 * clone in main and a list scan in the renderer. These tests pin the two
 * properties that make the window safe: same-stream updates merge into one
 * envelope with their deltas concatenated, and nothing overtakes a terminal
 * event of the same session.
 */
import assert from "node:assert/strict";

import test from "node:test";

const { createAgentEventBatcher, isStreamedAgentEvent, AGENT_STREAM_BATCH_MS } = await import(
  "../electron/main/runtime/agent-event-batcher.ts"
);

/** A timer and a clock the test moves by hand. */
function fakeClock() {
  let handler = null;
  let delay = 0;
  let current = 0;
  const clock = {
    cleared: 0,
    now: () => current,
    advance(ms) {
      current += ms;
    },
    setTimeoutImpl: (next, ms) => {
      handler = next;
      delay = ms;
      return 1;
    },
    clearTimeoutImpl: () => {
      handler = null;
      clock.cleared += 1;
    },
    /** Move the clock to the timer's deadline, then run it. */
    fire() {
      current += delay;
      const next = handler;
      handler = null;
      if (next) next();
    },
    scheduled: () => handler !== null,
    /** The delay the batcher asked for — this is what the two windows change. */
    lastDelay: () => delay,
  };
  return clock;
}

function update(sessionId, messageId, deltaText) {
  return {
    sessionId,
    ts: 1,
    event: {
      type: "message_update",
      stream: "delta",
      message: { id: messageId, role: "assistant", content: "", createdAt: "2026-12-03T00:00:00Z" },
      deltaText,
    },
  };
}

function terminal(sessionId, messageId) {
  return {
    sessionId,
    ts: 2,
    event: { type: "message_end", message: { id: messageId, role: "assistant", content: "hi" } },
  };
}

function harness(options = {}) {
  const sent = [];
  const clock = fakeClock();
  const batcher = createAgentEventBatcher({
    send: (envelope) => sent.push(envelope),
    intervalMs: AGENT_STREAM_BATCH_MS,
    focusedSessionId: options.focusedSessionId,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  });
  return { sent, clock, batcher };
}

test("only the repeating stream events are recognised", () => {
  assert.equal(isStreamedAgentEvent(update("s", "m", "x")), true);
  assert.equal(isStreamedAgentEvent({ sessionId: "s", event: { type: "tool_update", toolCallId: "t" } }), true);
  assert.equal(isStreamedAgentEvent(terminal("s", "m")), false);
  assert.equal(isStreamedAgentEvent({ sessionId: "s", event: { type: "agent_start" } }), false);
  assert.equal(isStreamedAgentEvent(null), false);
  assert.equal(isStreamedAgentEvent({}), false);
});

test("updates for one message inside the window merge into a single send", () => {
  const { sent, clock, batcher } = harness();
  batcher.push(update("s1", "m1", "Hel"));
  batcher.push(update("s1", "m1", "lo "));
  batcher.push(update("s1", "m1", "world"));
  assert.equal(batcher.pendingCount, 1, "one message stream, one queued envelope");
  assert.deepEqual(sent, [], "nothing is delivered before the window closes");
  clock.fire();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event.deltaText, "Hel" + "lo " + "world");
  assert.equal(batcher.pendingCount, 0);
});

test("different message streams of one session keep their own queue", () => {
  const { sent, clock, batcher } = harness();
  batcher.push(update("s1", "m1", "a"));
  batcher.push(update("s1", "m2", "b"));
  clock.fire();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((envelope) => envelope.event.message.id), ["m1", "m2"]);
});

test("two sessions streaming at once never merge into each other", () => {
  const { sent, clock, batcher } = harness();
  batcher.push(update("s1", "m1", "one"));
  batcher.push(update("s2", "m1", "two"));
  clock.fire();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((envelope) => envelope.sessionId), ["s1", "s2"]);
  assert.deepEqual(sent.map((envelope) => envelope.event.deltaText), ["one", "two"]);
});

test("a terminal event flushes the queued update first, so text never goes backwards", () => {
  const { sent, batcher } = harness();
  batcher.push(update("s1", "m1", "partial"));
  batcher.push(terminal("s1", "m1"));
  assert.equal(sent.length, 2, "the terminal event must not overtake the update");
  assert.equal(sent[0].event.type, "message_update");
  assert.equal(sent[0].event.deltaText, "partial");
  assert.equal(sent[1].event.type, "message_end");
});

test("a terminal event for another session does not delay this one", () => {
  const { sent, batcher } = harness();
  batcher.push(update("s1", "m1", "a"));
  batcher.push(terminal("s2", "m9"));
  // The flush is global on purpose: it keeps one insertion order for everything
  // queued, and the cost is one extra send, never a lost update.
  assert.deepEqual(sent.map((envelope) => envelope.event.type), ["message_update", "message_end"]);
});

test("a non-stream event with nothing queued is delivered immediately", () => {
  const { sent, clock, batcher } = harness();
  batcher.push({ sessionId: "s1", ts: 3, event: { type: "agent_start" } });
  assert.equal(sent.length, 1);
  assert.equal(clock.scheduled(), false, "no window is armed when nothing is queued");
});

test("the window is armed once and re-arms only after a flush", () => {
  const { clock, batcher } = harness();
  batcher.push(update("s1", "m1", "a"));
  batcher.push(update("s1", "m2", "b"));
  assert.equal(clock.scheduled(), true);
  clock.fire();
  assert.equal(clock.scheduled(), false);
  batcher.push(update("s1", "m3", "c"));
  assert.equal(clock.scheduled(), true, "a later burst opens a new window");
});

test("dispose drops what is queued instead of delivering it to a closed frame", () => {
  const { sent, clock, batcher } = harness();
  batcher.push(update("s1", "m1", "a"));
  batcher.dispose();
  assert.equal(batcher.pendingCount, 0);
  assert.equal(clock.scheduled(), false);
  clock.fire();
  assert.deepEqual(sent, [], "a disposed batcher never sends");
});

test("flushAll delivers immediately without waiting for the window", () => {
  const { sent, batcher } = harness();
  batcher.push(update("s1", "m1", "a"));
  batcher.flushAll();
  assert.equal(sent.length, 1);
  assert.equal(batcher.pendingCount, 0);
});

test("the focused session gets the fast window, every other session the slow one", () => {
  let focused = "s1";
  const { clock, batcher } = harness({ focusedSessionId: () => focused });

  batcher.push(update("s1", "m1", "watched"));
  assert.equal(clock.lastDelay(), 50, "the session on screen refreshes at the fast window");
  batcher.flushAll();

  batcher.push(update("s2", "m1", "background"));
  assert.equal(clock.lastDelay(), 200, "a session nobody is reading falls back");
});

test("with nothing focused, every session is treated as background", () => {
  const { clock, batcher } = harness({ focusedSessionId: () => null });
  batcher.push(update("s1", "m1", "x"));
  assert.equal(clock.lastDelay(), 200);
});

test("switching focus moves the fast window to the newly opened session", () => {
  let focused = "s1";
  const { clock, batcher } = harness({ focusedSessionId: () => focused });

  batcher.push(update("s1", "m1", "before"));
  assert.equal(clock.lastDelay(), 50);
  batcher.flushAll();

  focused = "s2";
  batcher.push(update("s2", "m1", "after"));
  assert.equal(clock.lastDelay(), 50, "the session the user just opened is fast");
  batcher.flushAll();

  batcher.push(update("s1", "m2", "left behind"));
  assert.equal(clock.lastDelay(), 200, "the session left behind falls back");
});

test("a slow session still delivers at its own deadline, not at the fast one", () => {
  const { sent, clock, batcher } = harness({ focusedSessionId: () => "s1" });
  batcher.push(update("s2", "m1", "background"));
  assert.equal(sent.length, 0, "nothing before the window closes");
  clock.fire();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event.deltaText, "background");
});
