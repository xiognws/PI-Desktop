/**
 * Unit tests for the desktop restart recovery pass.
 *
 * The host settles restart-interrupted work before any RPC is served; this
 * pass consumes the pending lists. The tests stub the host client and the
 * continuation launchers and verify the orchestration contract only: the
 * resume gate, per-session grouping, mode-run revival before a host-origin
 * continuation, and clearing exactly what was accepted. No real host, sidecar,
 * or session client is involved.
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

/**
 * Host stub where every session has no open mode run, i.e. the plain
 * conversation path that a normal chat session takes.
 */
function plainHost(extra = {}) {
  return stubHost({
    "backgroundTasks.pendingResume": { tasks: [] },
    "backgroundTasks.resumePending": { resumed: [], skipped: 0, autoResume: true },
    "settings.get": { backgroundJobAutoResumeEnabled: true },
    "modes.get": { run: null },
    "subagentTasks.clearPendingRestart": { cleared: 3 },
    ...extra,
  });
}

function makeDeps(host, overrides = {}) {
  const started = [];
  const logs = [];
  return {
    deps: {
      getHost: () => host,
      startModeContinuation: async (sessionId, origin, content) => {
        started.push({ sessionId, origin, content, channel: "mode" });
        return { ok: true };
      },
      startRecoveryContinuation: async (sessionId, content) => {
        started.push({ sessionId, content, channel: "recovery" });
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

test("plain session: one recovery turn per session, accepted ones cleared", async () => {
  const host = plainHost({ "subagentTasks.pendingRestart": PENDING });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.equal(started.length, 2, "one turn per session, not per delegation");
  assert.deepEqual(started.map((turn) => turn.sessionId), ["sess-1", "sess-2"]);
  assert.deepEqual(
    started.map((turn) => turn.channel),
    ["recovery", "recovery"],
    "a session without an open mode run must not use the mode-origin channel",
  );
  assert.match(started[0].content, /sweep the module for regressions/);
  assert.match(started[0].content, /land the fix/);
  assert.match(started[0].content, /Task tool/);

  const clear = host.calls.find(({ method }) => method === "subagentTasks.clearPendingRestart");
  assert.deepEqual(clear.params, {
    ids: ["call-1", "call-2", "call-3"],
  });
});

test("paused mode run: resumed first, then continued through the mode channel", async () => {
  const host = plainHost({
    "subagentTasks.pendingRestart": {
      tasks: [PENDING.tasks[0]],
    },
    "modes.get": [
      { run: { id: "run-1", state: "paused", revision: 7 } },
      { run: null },
    ],
    "modes.control": { run: { id: "run-1", state: "running", revision: 8 } },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  const control = host.calls.find(({ method }) => method === "modes.control");
  assert.deepEqual(control.params, {
    sessionId: "sess-1",
    runId: "run-1",
    action: "resume",
    expectedRevision: 7,
  });
  assert.equal(started.length, 1);
  assert.equal(started[0].channel, "mode", "a revived run continues via mode origin");
  assert.equal(started[0].origin, "host");
});

test("running mode run needs no control call", async () => {
  const host = plainHost({
    "subagentTasks.pendingRestart": { tasks: [PENDING.tasks[0]] },
    "modes.get": { run: { id: "run-1", state: "running", revision: 3 } },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.equal(
    host.calls.some(({ method }) => method === "modes.control"),
    false,
  );
  assert.equal(started[0].channel, "mode");
});

test("unrevivable run state falls back to a plain recovery turn", async () => {
  const host = plainHost({
    "subagentTasks.pendingRestart": { tasks: [PENDING.tasks[0]] },
    "modes.get": { run: { id: "run-1", state: "finished", revision: 9 } },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.equal(
    host.calls.some(({ method }) => method === "modes.control"),
    false,
  );
  assert.equal(started[0].channel, "recovery");
});

test("auto-resume off: no resume turn, candidates still cleared", async () => {
  const host = plainHost({
    "backgroundTasks.resumePending": { resumed: [], skipped: 0, autoResume: false },
    "subagentTasks.pendingRestart": PENDING,
    "settings.get": { backgroundJobAutoResumeEnabled: false },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.equal(started.length, 0, "setting off never starts resume turns");
  const clear = host.calls.find(({ method }) => method === "subagentTasks.clearPendingRestart");
  assert.ok(clear, "offered candidates are cleared so they do not nag on every boot");
});

test("refused resume turn keeps its candidates pending, others are cleared", async () => {
  const host = plainHost({ "subagentTasks.pendingRestart": PENDING });
  const { deps, started, logs } = makeDeps(host, {
    startRecoveryContinuation: async (sessionId, content) => {
      if (sessionId === "sess-1") {
        throw new Error("AGENT_BUSY");
      }
      started.push({ sessionId, content, channel: "recovery" });
      return { ok: true };
    },
  });
  await createRestartRecovery(deps).run();

  assert.deepEqual(started.map((turn) => turn.sessionId), ["sess-2"]);
  const clear = host.calls.find(({ method }) => method === "subagentTasks.clearPendingRestart");
  assert.deepEqual(
    clear.params,
    { ids: ["call-3"] },
    "a refused session's work was never re-run, so it must stay pending for the next boot",
  );
  assert.ok(
    logs.some(({ message }) => /sess-1/.test(message)),
    "the refusal stays observable",
  );
});

test("all resume turns refused: nothing is cleared", async () => {
  const host = plainHost({ "subagentTasks.pendingRestart": PENDING });
  const { deps } = makeDeps(host, {
    startRecoveryContinuation: async () => {
      throw new Error("AGENT_BUSY");
    },
  });
  await createRestartRecovery(deps).run();

  const clear = host.calls.find(({ method }) => method === "subagentTasks.clearPendingRestart");
  assert.equal(
    clear,
    undefined,
    "clearing on a total failure is what made recovery silently do nothing",
  );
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
test("resume that does not reach running falls back to a plain turn", async () => {
  const host = plainHost({
    "subagentTasks.pendingRestart": { tasks: [PENDING.tasks[0]] },
    "modes.get": { run: { id: "run-1", state: "waiting", revision: 4 } },
    "modes.control": { run: { id: "run-1", state: "waiting", revision: 5 } },
  });
  const { deps, started } = makeDeps(host);
  await createRestartRecovery(deps).run();

  assert.ok(host.calls.some(({ method }) => method === "modes.control"));
  assert.equal(
    started[0].channel,
    "recovery",
    "a run that stayed waiting cannot carry a host-origin continuation",
  );
});
