/**
 * Unit tests for the desktop restart recovery pass.
 *
 * The host settles restart-interrupted work before any RPC is served; this
 * pass consumes the pending lists. The tests stub the host client and the
 * mode-continuation launcher and verify the orchestration contract only: the
 * resume gate, per-session grouping, and clearing what was offered. No real
 * host, sidecar, or session client is involved.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const { createRestartRecovery, delegationResumeContent } = await import(
  "../main/runtime/restart-recovery.ts"
);

/** Build a host-call stub whose responses are queued per method. */
function stubHost(responsesByMethod) {
  const calls = [];
  const queues = new Map();
  for (const [method, list] of Object.entries(responsesByMethod)) {
    queues.set(method, Array.isArray(list) ? [...list] : [list]);
  }
  const call = async (method, params) => {
    calls.push({ method, params });
    const q = queues.get(method);
    if (!q || q.length === 0) {
      throw new Error(`no stubbed response for ${method}`);
    }
    const next = q.shift();
    if (typeof next === "function") return next(params);
    if (next && next.throw) throw next.throw;
    return next;
  };
  return { call, calls };
}

function makeDeps(host, overrides = {}) {
  const started = [];
  const logs = [];
  return {
    deps: {
      getHost: () => host,
      startModeContinuation: async (sessionId, content) => {
        started.push({ sessionId, content });
        return { ok: true };
      },
      isQuitting: () => false,
      log: (message, error) => logs.push({ message, error }),
      ...overrides,
    },
    started,
    logs,
  };
}

const PENDING = {
  tasks: [
    {
      toolCallId: "call-1",
      sessionId: "sess-1",
      agentName: "explorer",
      delegationId: "del-1",
      toolArgs: { task: "sweep the module for regressions" },
    },
    {
      toolCallId: "call-2",
      sessionId: "sess-1",
      agentName: "fixer",
      delegationId: "del-2",
      toolArgs: { task: "land the fix" },
    },
    {
      toolCallId: "call-3",
      sessionId: "sess-2",
      agentName: "explorer",
      delegationId: "del-3",
      toolArgs: { task: "map the rpc surface" },
    },
  ],
};

test("auto-resume on: one resume turn per session, cleared afterwards", async () => {
  const host = stubHost({
    "backgroundTasks.pendingResume": { tasks: [] },
    "backgroundTasks.resumePending": { resumed: [], skipped: 0, autoResume: true },
    "subagentTasks.pendingRestart": PENDING,
    "settings.get": { backgroundJobAutoResumeEnabled: true },
    "subagentTasks.clearPendingRestart": { cleared: 3 },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.equal(started.length, 2, "one turn per session, not per delegation");
  assert.deepEqual(started.map((turn) => turn.sessionId), ["sess-1", "sess-2"]);
  assert.match(started[0].content, /sweep the module for regressions/);
  assert.match(started[0].content, /land the fix/);
  assert.match(started[0].content, /Task tool/);

  const clear = host.calls.find(({ method }) => method === "subagentTasks.clearPendingRestart");
  assert.deepEqual(clear.params, {
    ids: ["call-1", "call-2", "call-3"],
  });
});

test("auto-resume off: no resume turn, candidates still cleared", async () => {
  const host = stubHost({
    "backgroundTasks.pendingResume": { tasks: [] },
    "backgroundTasks.resumePending": { resumed: [], skipped: 0, autoResume: false },
    "subagentTasks.pendingRestart": PENDING,
    "settings.get": { backgroundJobAutoResumeEnabled: false },
    "subagentTasks.clearPendingRestart": { cleared: 3 },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.equal(started.length, 0, "setting off never starts resume turns");
  const clear = host.calls.find(({ method }) => method === "subagentTasks.clearPendingRestart");
  assert.ok(clear, "offered candidates are cleared so they do not nag on every boot");
});

test("refused resume turn does not block clearing or other sessions", async () => {
  const host = stubHost({
    "backgroundTasks.pendingResume": { tasks: [] },
    "backgroundTasks.resumePending": { resumed: [], skipped: 0, autoResume: true },
    "subagentTasks.pendingRestart": PENDING,
    "settings.get": { backgroundJobAutoResumeEnabled: true },
    "subagentTasks.clearPendingRestart": { cleared: 3 },
  });
  const { deps, started } = makeDeps(host, {
    startModeContinuation: async (sessionId, content) => {
      if (sessionId === "sess-1") {
        throw new Error("AGENT_BUSY");
      }
      started.push({ sessionId, content });
      return { ok: true };
    },
  });
  await createRestartRecovery(deps).run();

  assert.deepEqual(started.map((turn) => turn.sessionId), ["sess-2"]);
  const clear = host.calls.find(({ method }) => method === "subagentTasks.clearPendingRestart");
  assert.ok(clear, "refused resumes keep their settlement; the offer is not retried forever");
});

test("no pending delegations: no setting read, no clear", async () => {
  const host = stubHost({
    "backgroundTasks.pendingResume": { tasks: [] },
    "backgroundTasks.resumePending": { resumed: [], skipped: 0, autoResume: true },
    "subagentTasks.pendingRestart": { tasks: [] },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.equal(started.length, 0);
  assert.equal(
    host.calls.some(({ method }) => method === "subagentTasks.clearPendingRestart"),
    false,
  );
});

test("resume pass always runs and tolerates host errors", async () => {
  const host = stubHost({
    "backgroundTasks.pendingResume": { tasks: [] },
    "backgroundTasks.resumePending": { throw: new Error("host busy") },
    "subagentTasks.pendingRestart": { tasks: [] },
  });
  const { deps } = makeDeps(host);
  await createRestartRecovery(deps).run();
  assert.ok(deps);
});

test("delegationResumeContent keeps the brief and the instruction", () => {
  const content = delegationResumeContent(PENDING.tasks.slice(0, 1));
  assert.match(content, /\[restart recovery\]/);
  assert.match(content, /explorer: sweep the module for regressions/);
  assert.match(content, /Re-run each of them now with the Task tool/);
});

test("delegationResumeContent truncates long briefs", () => {
  const content = delegationResumeContent([
    {
      toolCallId: "call-9",
      sessionId: "sess-9",
      agentName: "explorer",
      toolArgs: { task: "x".repeat(800) },
    },
  ]);
  const briefLine = content.split("\n").find((line) => line.startsWith("- explorer:"));
  assert.ok(briefLine.length <= 420, "brief is excerpted, not dumped");
});
