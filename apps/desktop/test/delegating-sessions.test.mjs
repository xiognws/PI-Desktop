/**
 * Delegating-session reduction, driven by synthetic transcripts.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(root, "apps", "desktop", ".scratch", "pi-delegating-"));
const bundlePath = join(temp, "delegating.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export {
        delegatingSessionsFromTranscripts,
        delegatingCountsFromTranscripts,
        overlayActiveTranscript,
        mergeLiveDelegatingCounts,
        runningSubagentCount,
        EMPTY_DELEGATING_SESSIONS,
        EMPTY_DELEGATING_COUNTS,
      } from "./src/features/chat/delegation/delegating-sessions";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: bundlePath,
  bundle: true,
  platform: "node",
  format: "cjs",
  alias: { "@pi-desktop/shared": join(root, "packages/shared/src/index.ts") },
});
const require = createRequire(import.meta.url);
const {
  delegatingSessionsFromTranscripts,
  delegatingCountsFromTranscripts,
  overlayActiveTranscript,
  mergeLiveDelegatingCounts,
  runningSubagentCount,
  EMPTY_DELEGATING_SESSIONS,
  EMPTY_DELEGATING_COUNTS,
} = require(bundlePath);
after(async () => { await rm(temp, { recursive: true, force: true }); });

function taskMessage(delegationId, toolStatus, resultStatus) {
  return {
    id: delegationId,
    role: "tool",
    content: "",
    createdAt: "2026-08-10T00:00:00.000Z",
    toolName: "Task",
    toolCallId: delegationId,
    toolStatus,
    toolArgs: { agent: "reviewer", description: `Task ${delegationId}` },
    ...(resultStatus
      ? { toolResult: { details: { delegationId, status: resultStatus } } }
      : {}),
  };
}
const userMessage = (id) => ({
  id, role: "user", content: "hi", createdAt: "2026-08-10T00:00:00.000Z",
});
function lifecycleRow(id, status) {
  return {
    id: `lw-${id}`,
    role: "tool",
    content: "",
    createdAt: "2026-08-10T00:00:00.000Z",
    toolName: "TaskWait",
    toolCallId: `lw-${id}`,
    toolStatus: "success",
    toolResult: {
      details: {
        delegations: [{ delegationId: id, agent: "reviewer", status }],
      },
    },
  };
}

test("a running Task marks only its own session as delegating", () => {
  const transcripts = {
    "s-a": [userMessage("u1"), taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
    "s-b": [userMessage("u2"), taskMessage("d2", "success", "completed")],
  };
  const result = delegatingSessionsFromTranscripts(transcripts);
  assert.deepEqual([...result], ["s-a"]);
});

test("a session with no running subagent yields the shared empty set", () => {
  const result = delegatingSessionsFromTranscripts({
    "s-b": [taskMessage("d2", "success", "completed")],
  });
  assert.equal(result, EMPTY_DELEGATING_SESSIONS);
});

test("ordinary tool rows and user rows do not create a delegation", () => {
  const ordinary = {
    id: "t1", role: "tool", content: "", createdAt: "2026-08-10T00:00:00.000Z",
    toolName: "Read", toolCallId: "t1", toolStatus: "success",
    toolResult: { details: { path: "/tmp/a" } },
  };
  const result = delegatingSessionsFromTranscripts({
    "s-c": [userMessage("u1"), ordinary],
  });
  assert.equal(result, EMPTY_DELEGATING_SESSIONS);
});

test("an ended turn downgrades leftover running nodes instead of lighting them", () => {
  const transcripts = {
    "s-a": [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
    "s-b": [taskMessage("d2", "success", "running"), lifecycleRow("d2", "running")],
  };
  const result = delegatingSessionsFromTranscripts(
    transcripts,
    (sessionId) => sessionId === "s-a",
  );
  assert.deepEqual([...result], ["s-a"]);
});

test("multiple sessions can delegate at once", () => {
  const result = delegatingSessionsFromTranscripts({
    "s-a": [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
    "s-b": [taskMessage("d2", "success", "running"), lifecycleRow("d2", "running")],
  });
  assert.deepEqual([...result].sort(), ["s-a", "s-b"]);
});

test("empty store is stable across calls", () => {
  assert.equal(
    delegatingSessionsFromTranscripts({}),
    delegatingSessionsFromTranscripts({}),
  );
});

test("the count reducer reports how many subagents are still running", () => {
  const transcripts = {
    "s-a": [
      taskMessage("d1", "success", "running"),
      lifecycleRow("d1", "running"),
      taskMessage("d2", "success", "running"),
      lifecycleRow("d2", "running"),
    ],
    "s-b": [taskMessage("d3", "success", "completed")],
  };
  const counts = delegatingCountsFromTranscripts(transcripts);
  assert.equal(counts.get("s-a"), 2, "two running rows count as two subagents");
  assert.equal(counts.has("s-b"), false, "a finished delegation is not counted");
});

test("an ended turn drops the count just as it drops the set entry", () => {
  const transcripts = {
    "s-a": [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
  };
  assert.equal(
    delegatingCountsFromTranscripts(transcripts, () => false),
    EMPTY_DELEGATING_COUNTS,
    "stale running nodes on a settled turn must not light the count",
  );
});

test("the set and the count agree on which sessions are delegating", () => {
  const transcripts = {
    "s-a": [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
    "s-b": [taskMessage("d2", "success", "running"), lifecycleRow("d2", "running")],
    "s-c": [taskMessage("d3", "success", "completed")],
  };
  const sessions = delegatingSessionsFromTranscripts(transcripts);
  const counts = delegatingCountsFromTranscripts(transcripts);
  assert.deepEqual([...sessions].sort(), [...counts.keys()].sort());
});

test("a stale retained copy cannot keep a subagent badge after the session comes back", () => {
  const stale = [
    userMessage("u1"),
    taskMessage("d1", "success", "running"),
    lifecycleRow("d1", "running"),
  ];
  const live = [
    userMessage("u1"),
    taskMessage("d1", "success", "completed"),
    lifecycleRow("d1", "completed"),
  ];
  const retained = { "s-a": stale };
  const before = delegatingCountsFromTranscripts(retained, () => true);
  assert.equal(before.get("s-a"), 1, "the stale snapshot alone lights the badge");
  const after = delegatingCountsFromTranscripts(
    overlayActiveTranscript(retained, "s-a", live),
    () => true,
  );
  assert.equal(after.get("s-a") ?? 0, 0, "the live transcript clears it");
});

test("overlaying the active transcript leaves other sessions untouched", () => {
  const a = [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")];
  const b = [taskMessage("d2", "success", "running"), lifecycleRow("d2", "running")];
  const retained = { "s-a": a, "s-b": b };
  assert.equal(overlayActiveTranscript(retained, undefined, a), retained);
  assert.equal(overlayActiveTranscript(retained, "s-a", []), retained);
  const overlaid = overlayActiveTranscript(retained, "s-a", [userMessage("u1")]);
  assert.notEqual(overlaid, retained);
  assert.equal(overlaid["s-b"], b, "a cached session keeps its snapshot");
  assert.equal(overlaid["s-a"].length, 1, "the active session uses its live rows");
});

function workerToolRow(id, agentName, toolStatus, toolCallId) {
  return {
    id, role: "tool", content: "", createdAt: "2026-08-10T00:00:00.000Z",
    toolName: "Bash", toolCallId, toolStatus, agentName,
    toolResult: { content: "ok" },
  };
}

test("an abnormally exited worker leaves a running Task but no live tool row", () => {
  const transcripts = {
    "s-a": [
      userMessage("u1"),
      taskMessage("d1", "success", "running"),
      lifecycleRow("d1", "running"),
      workerToolRow("t1", "explorer", "success", "c1"),
      workerToolRow("t2", "explorer", "error", "c2"),
    ],
  };
  assert.equal(
    delegatingCountsFromTranscripts(transcripts, () => true).get("s-a") ?? 0,
    0,
    "a stale running Task with only terminal worker tools is not a live delegation",
  );
});

test("a still-running worker tool keeps the delegation badge lit", () => {
  const transcripts = {
    "s-a": [
      taskMessage("d1", "success", "running"),
      lifecycleRow("d1", "running"),
      workerToolRow("t1", "explorer", "running", "c1"),
    ],
  };
  assert.equal(delegatingCountsFromTranscripts(transcripts, () => true).get("s-a"), 1);
});

test("a freshly dispatched worker with no tool row yet still trusts the Task", () => {
  const transcripts = {
    "s-a": [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
  };
  assert.equal(delegatingCountsFromTranscripts(transcripts, () => true).get("s-a"), 1);
});

function liveSubagent(delegationId, status) {
  return {
    delegationId,
    sessionId: "s-a",
    agentName: "reviewer",
    status,
    turns: 1,
    toolCalls: 2,
    startedAt: 0,
  };
}

test("the scheduler snapshot counts only running subagents", () => {
  assert.equal(
    runningSubagentCount([
      liveSubagent("d1", "running"),
      liveSubagent("d2", "running"),
      liveSubagent("d3", "completed"),
      liveSubagent("d4", "aborted"),
      liveSubagent("d5", "failed"),
    ]),
    2,
  );
  assert.equal(runningSubagentCount([]), 0);
});

test("a live scheduler snapshot revives the count after the parent turn ends", () => {
  // The transcript mapper must reconstruct leftover running Task nodes as
  // aborted once the turn is no longer live, so the transcript pass alone
  // reports nothing; the sidecar registry is the liveness truth in that
  // window and must keep the "N subagents" state lit.
  const transcripts = {
    "s-a": [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
  };
  assert.equal(
    delegatingCountsFromTranscripts(transcripts, () => false),
    EMPTY_DELEGATING_COUNTS,
    "precondition: the transcript pass drops a settled turn's leftovers",
  );
  const merged = mergeLiveDelegatingCounts(
    delegatingCountsFromTranscripts(transcripts, () => false),
    { "s-a": [liveSubagent("d1", "running"), liveSubagent("d2", "running")] },
  );
  assert.equal(merged.get("s-a"), 2);
});

test("the live fold never downgrades the transcript reduction", () => {
  const transcripts = {
    "s-a": [
      taskMessage("d1", "success", "running"),
      lifecycleRow("d1", "running"),
      taskMessage("d2", "success", "running"),
      lifecycleRow("d2", "running"),
    ],
  };
  const counts = delegatingCountsFromTranscripts(transcripts, () => true);
  const merged = mergeLiveDelegatingCounts(counts, {
    "s-a": [liveSubagent("d1", "running")],
  });
  assert.equal(merged.get("s-a"), 2, "a thinner snapshot must not shrink the count");
});

test("sessions without a scheduler snapshot keep their transcript count", () => {
  const transcripts = {
    "s-a": [taskMessage("d1", "success", "running"), lifecycleRow("d1", "running")],
  };
  const counts = delegatingCountsFromTranscripts(transcripts, () => true);
  assert.equal(mergeLiveDelegatingCounts(counts, {}).get("s-a"), 1);
  assert.equal(
    mergeLiveDelegatingCounts(counts, { "s-b": [liveSubagent("d9", "completed")] }),
    counts,
    "no live claim means the transcript map passes through unchanged",
  );
});
