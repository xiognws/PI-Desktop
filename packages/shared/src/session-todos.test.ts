import assert from "node:assert/strict";
import { test } from "vitest";
import { todoGraphState } from "./session-todos.js";
import type { SessionTodo } from "./session-todos.js";

const todo = (over: Partial<SessionTodo> & { content: string }): SessionTodo => ({
  status: "pending",
  priority: "medium",
  ...over,
});

test("a row with no dependencies is startable", () => {
  const graph = todoGraphState([todo({ content: "read the spec" })]);
  assert.deepEqual(graph.rows[0].blockedBy, []);
  assert.equal(graph.ready, 1);
  assert.equal(graph.blocked, 0);
});

test("a row waiting on an unfinished dependency is blocked, and names it", () => {
  const graph = todoGraphState([
    todo({ id: "spec", content: "read the spec", status: "in_progress" }),
    todo({ id: "parser", content: "write the parser", dependsOn: ["spec"] }),
  ]);
  assert.deepEqual(graph.rows[1].blockedByIds, ["spec"]);
  assert.deepEqual(graph.rows[1].blockedBy, ["read the spec"]);
  assert.equal(graph.blocked, 1);
  assert.equal(graph.ready, 0);
});

test("a completed dependency unblocks the row that names it", () => {
  const graph = todoGraphState([
    todo({ id: "spec", content: "read the spec", status: "completed" }),
    todo({ id: "parser", content: "write the parser", dependsOn: ["spec"] }),
  ]);
  assert.deepEqual(graph.rows[1].blockedBy, []);
  assert.equal(graph.ready, 1);
});

test("a cancelled dependency still blocks: cancelling is not doing", () => {
  const graph = todoGraphState([
    todo({ id: "spec", content: "read the spec", status: "cancelled" }),
    todo({ id: "parser", content: "write the parser", dependsOn: ["spec"] }),
  ]);
  assert.deepEqual(graph.rows[1].blockedByIds, ["spec"]);
});

test("an id that is no longer in the list cannot freeze a row", () => {
  // The host refuses an unknown dependency on write; a snapshot read from an older
  // build must still render, so a ghost id is ignored rather than waited on.
  const graph = todoGraphState([todo({ content: "orphan", dependsOn: ["ghost"] })]);
  assert.deepEqual(graph.rows[0].blockedBy, []);
  assert.equal(graph.ready, 1);
});

test("a finished row is never reported as waiting", () => {
  const graph = todoGraphState([
    todo({ id: "a", content: "first", status: "pending" }),
    todo({ id: "b", content: "second", status: "completed", dependsOn: ["a"] }),
  ]);
  assert.deepEqual(graph.rows[1].blockedBy, []);
  assert.equal(graph.blocked, 0, "only pending rows are counted");
});

test("the counts describe only what can be started", () => {
  const graph = todoGraphState([
    todo({ id: "a", content: "a", status: "in_progress" }),
    todo({ id: "b", content: "b", status: "pending" }),
    todo({ id: "c", content: "c", dependsOn: ["a"] }),
    todo({ id: "d", content: "d", status: "completed" }),
  ]);
  assert.equal(graph.ready, 1, "b is startable, in_progress and completed are neither");
  assert.equal(graph.blocked, 1, "c waits on a");
});
