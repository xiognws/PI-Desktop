import assert from "node:assert/strict";
import test from "node:test";
import { registerReadToolResultTool } from "../electron/main/runtime/read-tool-result-local-tool.ts";

function harness(host) {
  let registered;
  const sidecar = {
    setLocalTool(name, handler) {
      registered = { name, handler };
    },
  };
  registerReadToolResultTool(sidecar, () => host);
  assert.equal(registered.name, "ReadToolResult");
  return registered.handler;
}

test("ReadToolResult validates its arguments and requires a live host", async () => {
  const handler = harness(undefined);
  for (const args of [
    {},
    { callId: "   " },
    { callId: "call-1", offset: -1 },
    { callId: "call-1", limit: 0 },
  ]) {
    const result = await handler({ args, sessionId: "session-1" });
    assert.equal(result.ok, false);
    assert.equal(result.isError, true);
  }
  const unavailable = await handler({ args: { callId: "call-1" }, sessionId: "session-1" });
  assert.match(unavailable.content, /host is unavailable/);
});

test("ReadToolResult pages a stored result through the host RPC", async () => {
  const calls = [];
  const handler = harness({
    async call(method, params) {
      calls.push({ method, params });
      return {
        callId: "call-1",
        toolName: "Bash",
        status: "success",
        chars: 9000,
        offset: 0,
        nextOffset: 8000,
        truncated: true,
        text: "build log",
      };
    },
  });
  const result = await handler({
    args: { callId: " call-1 ", offset: 0.9, limit: 7999.8 },
    sessionId: "session-1",
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    {
      method: "session.readToolResult",
      params: { sessionId: "session-1", callId: "call-1", offset: 0, limit: 7999 },
    },
  ]);
  assert.match(result.content, /^\[ReadToolResult Bash callId call-1 status success chars 9000 offset 0 nextOffset 8000 truncated\]\nbuild log/);
  assert.match(result.content, /\[more: call ReadToolResult with callId "call-1" offset 8000\]$/);
});

test("ReadToolResult surfaces host failures as an error tool result", async () => {
  const handler = harness({
    async call() {
      throw new Error("CALL_NOT_FOUND: no tool call with that callId in this session");
    },
  });
  const result = await handler({ args: { callId: "missing" }, sessionId: "session-1" });
  assert.equal(result.ok, false);
  assert.equal(result.isError, true);
  assert.match(result.content, /CALL_NOT_FOUND/);
});
