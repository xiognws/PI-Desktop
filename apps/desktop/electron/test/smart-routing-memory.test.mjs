/**
 * The router's memory of "how heavy was the last turn".
 *
 * `decideTurnTier` can only tell that "继续" is a continuation when something says
 * the previous turn did work. That memory is built by watching the event stream,
 * and it is written to `smart-routing.json` on close. When the closing event never
 * arrives the file stays `{"sessions":{}}` — and every short prompt, continuation
 * included, falls through to `simple-turn` on the cheap half. That is the failure
 * this test exists for.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSmartRouting } from "../main/runtime/smart-routing.ts";

const SESSION = "s-1";

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "smart-routing-"));
  const lines = [];
  const routing = createSmartRouting({
    statePath: join(dir, "smart-routing.json"),
    logger: {
      app: (_channel, _level, message, payload) => {
        lines.push({ message, payload });
      },
    },
  });
  return {
    routing,
    lines,
    statePath: join(dir, "smart-routing.json"),
    read: () => JSON.parse(readFileSync(join(dir, "smart-routing.json"), "utf8")),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const toolStart = (sessionId = SESSION) => ({
  sessionId,
  ts: 1,
  event: { type: "tool_start", toolName: "Bash", toolCallId: "c1", args: {} },
});

const messageEnd = (sessionId = SESSION) => ({
  sessionId,
  ts: 2,
  event: { type: "message_end", message: { id: "m1", role: "assistant", content: "done" } },
});

test("a turn that ends on turn_end is remembered", () => {
  const h = harness();
  try {
    h.routing.observeEvent(toolStart());
    h.routing.observeEvent(messageEnd());
    h.routing.observeEvent({ sessionId: SESSION, ts: 3, event: { type: "turn_end" } });
    h.routing.flush();
    const state = h.read().sessions[SESSION];
    assert.ok(state, "the session is remembered");
    assert.equal(state.previousTurnSteps, 1);
    assert.equal(state.previousTurnUsedTools, true);
  } finally {
    h.dispose();
  }
});

test("a kernel that only sends agent_end still closes the turn", () => {
  // The Rust kernel closes a prompt with `agent_end`; a router that waits only for
  // `turn_end` never sees a turn close and keeps no memory at all.
  const h = harness();
  try {
    h.routing.observeEvent(toolStart());
    h.routing.observeEvent(messageEnd());
    h.routing.observeEvent({ sessionId: SESSION, ts: 3, event: { type: "agent_end", messageIds: ["m1"] } });
    h.routing.flush();
    const state = h.read().sessions[SESSION];
    assert.ok(state, "the session is remembered after agent_end");
    assert.equal(state.previousTurnSteps, 1);
  } finally {
    h.dispose();
  }
});

test("a delegate's tool calls do not count as the turn's own steps", () => {
  const h = harness();
  try {
    h.routing.observeEvent({ ...toolStart(), parentToolCallId: "call-task" });
    h.routing.observeEvent(toolStart());
    h.routing.observeEvent({ sessionId: SESSION, ts: 3, event: { type: "turn_end" } });
    h.routing.flush();
    assert.equal(h.read().sessions[SESSION].previousTurnSteps, 1);
  } finally {
    h.dispose();
  }
});

test("an empty turn leaves a marker for the next turn instead of a silent zero", () => {
  const h = harness();
  try {
    h.routing.observeEvent({ sessionId: SESSION, ts: 1, event: { type: "turn_end" } });
    h.routing.flush();
    const state = h.read().sessions[SESSION];
    assert.ok(state, "a closed turn is still remembered");
    assert.equal(state.stickyMain, 1, "a turn that produced nothing owes the next one supervision");
  } finally {
    h.dispose();
  }
});
