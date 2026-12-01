import assert from "node:assert/strict";
import test from "node:test";

const { adaptKernelEvent, adaptKernelMessage, adaptKernelUsage } = await import(
  "../electron/main/kernel/kernel-adapter.ts"
);

/*
 * The kernel speaks its own vocabulary; the renderer, the persistence outbox and
 * the transcript consume `AgentEventEnvelope`. These cases pin the translation
 * against frames recorded from the real binary
 * (`target/debug/nubo-proto.exe serve`, scripted provider), so a change on
 * either side shows up as a failing mapping instead of a blank transcript.
 */

/** Recorded from the real kernel: one scripted text turn. */
const RECORDED = {
  messageEnd: {
    type: "message_end",
    message: {
      created_at_ms: 1795140248789,
      id: "0fac54d9-06ea-4533-8c1c-40ab2ae79d20",
      parts: [{ text: "hello-from-kernel", type: "text" }],
      role: "assistant",
      stop_reason: "end_turn",
      usage: {
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
    },
  },
  messageUpdate: {
    type: "message_update",
    deltaText: "hello-from-kernel",
    message: {
      created_at_ms: 1795140248789,
      id: "0fac54d9-06ea-4533-8c1c-40ab2ae79d20",
      parts: [{ text: "hello-from-kernel", type: "text" }],
      role: "assistant",
    },
    stream: "delta",
  },
  usage: {
    type: "usage",
    usage: {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 12,
      outputTokens: 8,
      reasoningTokens: 3,
    },
  },
  status: {
    type: "status",
    status: {
      currentTurnId: "turn-1",
      isRunning: true,
      pendingToolConfirmations: 0,
      sessionId: "probe-session",
    },
  },
  skillReview: { type: "skill_review", outcome: "skipped", reason: "too-few-tools" },
  agentEnd: { type: "agent_end", messageIds: ["0fac54d9-06ea-4533-8c1c-40ab2ae79d20"] },
};

const envelope = (event) => ({
  sessionId: "probe-session",
  turnId: "turn-1",
  ts: 1795140248789,
  event,
});

test("a recorded assistant message becomes a renderable UiMessage", () => {
  const adapted = adaptKernelEvent(envelope(RECORDED.messageEnd));
  assert.ok(adapted);
  assert.equal(adapted.sessionId, "probe-session");
  assert.equal(adapted.turnId, "turn-1");
  assert.equal(adapted.event.type, "message_end");
  const message = adapted.event.message;
  assert.equal(message.id, "0fac54d9-06ea-4533-8c1c-40ab2ae79d20");
  assert.equal(message.role, "assistant");
  assert.equal(message.content, "hello-from-kernel");
  assert.equal(message.status, "complete");
  assert.equal(message.createdAt, new Date(1795140248789).toISOString());
  assert.equal(message.usage.totalTokens, 0);
  assert.equal(message.outputTruncated, undefined);
});

test("a streaming frame keeps the append-only contract", () => {
  const adapted = adaptKernelEvent(envelope(RECORDED.messageUpdate));
  assert.ok(adapted);
  assert.equal(adapted.event.type, "message_update");
  assert.equal(adapted.event.stream, "delta");
  assert.equal(adapted.event.deltaText, "hello-from-kernel");
  assert.equal(adapted.event.message.content, "hello-from-kernel");
});

test("usage totals are computed because the kernel reports the parts only", () => {
  const adapted = adaptKernelEvent(envelope(RECORDED.usage));
  assert.ok(adapted);
  assert.equal(adapted.event.type, "usage");
  assert.deepEqual(adapted.event.usage, {
    inputTokens: 12,
    outputTokens: 8,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 3,
    totalTokens: 20,
  });
});

test("status carries the running flag the composer lock reads", () => {
  const adapted = adaptKernelEvent(envelope(RECORDED.status));
  assert.ok(adapted);
  assert.equal(adapted.event.type, "status");
  assert.equal(adapted.event.status.isRunning, true);
  assert.equal(adapted.event.status.currentTurnId, "turn-1");
  assert.equal(adapted.event.status.sessionId, "probe-session");
});

test("skill_review and agent_end pass through unchanged", () => {
  const review = adaptKernelEvent(envelope(RECORDED.skillReview));
  assert.deepEqual(review.event, { type: "skill_review", outcome: "skipped", reason: "too-few-tools" });
  const end = adaptKernelEvent(envelope(RECORDED.agentEnd));
  assert.deepEqual(end.event, { type: "agent_end", messageIds: [RECORDED.agentEnd.messageIds[0]] });
});

test("a schema-constrained answer arrives with the kernel's verdict", () => {
  // ADR 0426: the verdict is the kernel's, about the exact text it produced.
  const passed = adaptKernelEvent(
    envelope({
      ...RECORDED.agentEnd,
      structured: { ok: true, value: { title: "plan", steps: [] }, errors: [], unsupported: [] },
    }),
  );
  assert.deepEqual(passed.event.structured, {
    ok: true,
    value: { title: "plan", steps: [] },
    errors: [],
    unsupported: [],
  });

  const failed = adaptKernelEvent(
    envelope({
      ...RECORDED.agentEnd,
      structured: { ok: false, errors: ["$.steps: required field is missing"], unsupported: ["$.oneOf"] },
    }),
  );
  assert.equal(failed.event.structured.ok, false);
  assert.deepEqual(failed.event.structured.errors, ["$.steps: required field is missing"]);
  assert.deepEqual(failed.event.structured.unsupported, ["$.oneOf"]);

  // No schema on the request means no verdict: absence is not a pass.
  const plain = adaptKernelEvent(envelope(RECORDED.agentEnd));
  assert.equal(plain.event.structured, undefined);

  // A malformed verdict is dropped rather than half-translated.
  const malformed = adaptKernelEvent(
    envelope({ ...RECORDED.agentEnd, structured: { errors: ["x"] } }),
  );
  assert.equal(malformed.event.structured, undefined);
});

test("thinking parts stay separate from the answer text", () => {
  const message = adaptKernelMessage({
    id: "m1",
    role: "assistant",
    created_at_ms: 1795140248789,
    parts: [
      { type: "thinking", text: "weigh options" },
      { type: "text", text: "answer" },
    ],
  });
  assert.equal(message.content, "answer");
  assert.equal(message.thinking, "weigh options");
});

test("a truncated provider answer is marked, not silently shortened", () => {
  const message = adaptKernelMessage({
    id: "m1",
    role: "assistant",
    created_at_ms: 1795140248789,
    parts: [{ type: "text", text: "half a sen" }],
    stop_reason: "max_tokens",
  });
  assert.equal(message.outputTruncated, true);
  assert.equal(message.status, "complete");
});

test("an aborted turn is stored as aborted", () => {
  const message = adaptKernelMessage({
    id: "m1",
    role: "assistant",
    created_at_ms: 0,
    parts: [{ type: "text", text: "" }],
    stop_reason: "aborted",
  });
  assert.equal(message.status, "aborted");
});

test("frames the contract cannot address are refused instead of guessed", () => {
  assert.equal(adaptKernelEvent(null), null);
  assert.equal(adaptKernelEvent({ event: { type: "agent_start" } }), null, "no session id");
  assert.equal(adaptKernelEvent(envelope({ type: "not_a_kernel_event" })), null);
  assert.equal(adaptKernelEvent(envelope({ type: "message_end", message: { role: "assistant" } })), null);
  assert.equal(adaptKernelMessage({ role: "assistant" }), null, "no id");
  assert.equal(adaptKernelMessage({ id: "m1", role: "narrator" }), null, "unknown role");
  assert.equal(adaptKernelUsage(undefined), null);
});

/*
 * `planning_state` is the plan/goal negotiation the renderer draws. The payload
 * comes from the kernel as the host's own proposal, so the mapping is field for
 * field against `PlanningStateEvent` in `@pi-workspace/shared`: a renamed field
 * means the review panel silently never opens.
 */
test("an accepted submission becomes a planning_state the renderer can open", () => {
  const adapted = adaptKernelEvent(
    envelope({
      type: "planning_state",
      state: "awaiting_approval",
      kind: "plan",
      proposalId: "proposal-1",
      title: "Fix the parser",
      markdown: "# Plan\n1. read the test",
      question: "Run this plan?",
      artifact: { relativePath: ".pi/plan/proposal-1.md", sha256: "abc123", sizeBytes: 42 },
      version: 1,
      plan: "# Plan\n1. read the test",
      proposal: {
        id: "proposal-1",
        sessionId: "probe-session",
        turnId: "turn-1",
        toolCallId: "call_1",
        kind: "plan",
        title: "Fix the parser",
        markdown: "# Plan\n1. read the test",
        question: "Run this plan?",
        version: 1,
        status: "pending",
        plan: "# Plan\n1. read the test",
      },
    })
  );
  assert.ok(adapted);
  assert.equal(adapted.sessionId, "probe-session");
  assert.equal(adapted.event.type, "planning_state");
  assert.equal(adapted.event.state, "awaiting_approval");
  assert.equal(adapted.event.kind, "plan");
  assert.equal(adapted.event.proposalId, "proposal-1");
  assert.equal(adapted.event.title, "Fix the parser");
  assert.equal(adapted.event.markdown, "# Plan\n1. read the test");
  assert.equal(adapted.event.question, "Run this plan?");
  assert.deepEqual(adapted.event.artifact, {
    relativePath: ".pi/plan/proposal-1.md",
    sha256: "abc123",
    sizeBytes: 42,
  });
  assert.equal(adapted.event.version, 1);
  assert.equal(adapted.event.plan, "# Plan\n1. read the test");
  assert.equal(adapted.event.proposal.id, "proposal-1");
  // Fields the kernel left unset stay absent: the renderer reads presence.
  assert.equal(adapted.event.action, undefined);
  assert.equal(adapted.event.executionId, undefined);
  assert.equal(adapted.event.executionState, undefined);
});

test("a mode transition carries the state and nothing invented", () => {
  const planning = adaptKernelEvent(envelope({ type: "planning_state", state: "planning", kind: "plan" }));
  assert.deepEqual(planning.event, { type: "planning_state", state: "planning", kind: "plan" });
  const inactive = adaptKernelEvent(envelope({ type: "planning_state", state: "inactive" }));
  assert.deepEqual(inactive.event, { type: "planning_state", state: "inactive" });
});

test("a planning_state this contract cannot address is dropped, not guessed", () => {
  // An unknown state would drive a mode the renderer has no branch for.
  assert.equal(adaptKernelEvent(envelope({ type: "planning_state", state: "thinking" })), null);
  assert.equal(adaptKernelEvent(envelope({ type: "planning_state" })), null, "no state");
  // A half-parsed artifact points at a file the review cannot open.
  const noArtifact = adaptKernelEvent(
    envelope({
      type: "planning_state",
      state: "awaiting_approval",
      artifact: { relativePath: ".pi/plan/x.md" },
    })
  );
  assert.equal(noArtifact.event.artifact, undefined);
  // A proposal without an id cannot be keyed by the checkpoint store.
  const noProposal = adaptKernelEvent(
    envelope({ type: "planning_state", state: "awaiting_approval", proposal: { title: "t" } })
  );
  assert.equal(noProposal.event.proposal, undefined);
  // Unknown permission modes and execution states are not passed through.
  const unknown = adaptKernelEvent(
    envelope({
      type: "planning_state",
      state: "awaiting_approval",
      targetPermissionMode: "yolo",
      executionState: "exploded",
    })
  );
  assert.equal(unknown.event.targetPermissionMode, undefined);
  assert.equal(unknown.event.executionState, undefined);
});

test("a kernel error keeps its own code and message instead of a generic one", () => {
  // Recorded shape: the Rust kernel flattens the error onto the event. Reading
  // only a nested `error` object reported every one of these as
  // "RUNTIME_ERROR / agent runtime error", which tells a user nothing.
  const flat = adaptKernelEvent(
    envelope({
      type: "error",
      code: "CONTEXT_TOO_LARGE",
      message: "request exceeds the model context window",
    })
  );
  assert.deepEqual(flat.event, {
    type: "error",
    error: { code: "CONTEXT_TOO_LARGE", message: "request exceeds the model context window" },
  });

  // The Node sidecar nests the same fields; that shape must keep working.
  const nested = adaptKernelEvent(
    envelope({
      type: "error",
      error: { code: "PROVIDER_ERROR", message: "429 soft_rate", retriable: true },
    })
  );
  assert.deepEqual(nested.event, {
    type: "error",
    error: { code: "PROVIDER_ERROR", message: "429 soft_rate", retriable: true },
  });

  // Only a frame with neither form falls back to the generic pair.
  const empty = adaptKernelEvent(envelope({ type: "error" }));
  assert.deepEqual(empty.event.error, { code: "RUNTIME_ERROR", message: "agent runtime error" });
});

test("keeps the request timings the kernel measured", () => {
  // Without these the inspector reports "unavailable" forever, even though the kernel
  // timed the request and the host stored the numbers.
  const message = adaptKernelMessage({
    id: "m-1", role: "assistant", parts: [{ type: "text", text: "answer" }],
    created_at_ms: 1_700_000_000_000,
    provider_wait_ms: 640, model_stream_duration_ms: 2_360, response_duration_ms: 3_000,
  });
  assert.equal(message.providerWaitMs, 640);
  assert.equal(message.modelStreamDurationMs, 2_360);
  assert.equal(message.responseDurationMs, 3_000);
});

test("leaves the timings off a message that was never timed", () => {
  const message = adaptKernelMessage({
    id: "m-2", role: "assistant", parts: [{ type: "text", text: "answer" }],
    created_at_ms: 1_700_000_000_000,
  });
  assert.equal("providerWaitMs" in message, false);
  assert.equal("responseDurationMs" in message, false);
});

test("accepts camelCase timings from a host-shaped message", () => {
  // The persisted row comes back camelCase; the same adapter reads both directions.
  const message = adaptKernelMessage({
    id: "m-3", role: "assistant", parts: [{ type: "text", text: "answer" }],
    createdAtMs: 1_700_000_000_000,
    providerWaitMs: 100, modelStreamDurationMs: 200, responseDurationMs: 300,
  });
  assert.equal(message.responseDurationMs, 300);
  assert.equal(message.providerWaitMs, 100);
});

test("carries a priced request's cost in dollars, not micro-dollars", () => {
  // The kernel prices in integer micro-dollars; every reader of MessageUsageCost
  // speaks dollars, so the conversion happens exactly here (ADR 0419).
  const envelope = {
    sessionId: "s-1",
    event: {
      type: "usage",
      usage: { inputTokens: 1_000, outputTokens: 500 },
      cost: { input: 3_000_000, output: 15_000_000, cacheRead: 600_000, cacheWrite: 0, total: 18_600_000 },
    },
  };
  const adapted = adaptKernelEvent(envelope);
  assert.equal(adapted.event.type, "usage");
  assert.deepEqual(adapted.event.usage.cost, {
    input: 3, output: 15, cacheRead: 0.6, cacheWrite: 0, total: 18.6,
  });
  assert.equal(adapted.event.usage.costStatus, "reported");
});

test("an unpriced request has no cost, which is not the same as costing nothing", () => {
  const adapted = adaptKernelEvent({
    sessionId: "s-1",
    event: { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
  });
  assert.equal("cost" in adapted.event.usage, false);
  assert.equal("costStatus" in adapted.event.usage, false);
  // A free model reports zeros and keeps them.
  const free = adaptKernelUsage(
    { inputTokens: 10, outputTokens: 5 },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  );
  assert.deepEqual(free.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
});
