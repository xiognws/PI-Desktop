import assert from "node:assert/strict";
import test from "node:test";

/*
 * A background command that ends is the one event this app produces on its own that
 * means something. These cases pin the two things that can go wrong: reporting the
 * same completion on every read (the registry keeps finished tasks around), and
 * reporting a task a person stopped as if it had finished.
 */

const {
  createBackgroundTaskFeed,
  finishedSince,
  hasFinished,
  trackStates,
  triggerForFinishedTask,
} = await import("../main/supervisor-task-events.ts");

const task = (id, state, exitCode) => ({
  id,
  sessionId: "s-1",
  command: `pnpm test ${id}`,
  state,
  ...(exitCode === undefined ? {} : { exitCode }),
});

test("only a terminal state counts as finished, and a stop is not one", () => {
  assert.equal(hasFinished("exited"), true);
  assert.equal(hasFinished("failed"), true);
  assert.equal(hasFinished("running"), false);
  // A person killed it: waking the supervisor would only suggest restarting it.
  assert.equal(hasFinished("stopped"), false);
});

test("a completion is reported once, however often the registry is re-read", () => {
  const known = new Map();
  const tasks = [task("a", "running"), task("b", "exited", 0), task("c", "stopped")];

  const first = finishedSince(known, tasks);
  assert.deepEqual(
    first.map((entry) => entry.id),
    ["b"],
    "a running task and a stopped one are not news",
  );
  trackStates(known, tasks);
  assert.deepEqual(finishedSince(known, tasks), [], "the same completion is not news twice");

  // It finishes again in a different way later: that is a new fact.
  const again = [task("a", "failed", 2), task("b", "exited", 0), task("c", "stopped")];
  assert.deepEqual(
    finishedSince(known, again).map((entry) => entry.id),
    ["a"],
  );
});

test("the event is the kernel's wire shape, on the session's own thread", () => {
  const trigger = triggerForFinishedTask(task("a", "exited", 3), "supervisor:session-1");
  assert.equal(trigger.id, "task:a:exited");
  assert.deepEqual(trigger.source, { kind: "internal", channel: "background-tasks" });
  assert.equal(
    trigger.threadKey,
    "supervisor:session-1",
    "a finished command continues the thread that started it",
  );
  assert.match(trigger.summary, /pnpm test a/);
  assert.match(trigger.summary, /exit code 3/);
  assert.equal(trigger.addressedToAgent, true);

  const failed = triggerForFinishedTask(task("b", "failed"), "t");
  assert.match(failed.summary, /failed/);
  const noCode = triggerForFinishedTask(task("c", "exited"), "t");
  assert.match(noCode.summary, /finished/);
  assert.doesNotMatch(noCode.summary, /exit code/);
});

test("the feed reports each completion once and survives an unreadable registry", async () => {
  const reported = [];
  let answer = { tasks: [task("a", "running")] };
  const feed = createBackgroundTaskFeed({
    list: async () => answer,
    report: (finished) => reported.push(finished.id),
  });

  await feed.refresh();
  assert.deepEqual(reported, [], "a running task is not a completion");

  answer = { tasks: [task("a", "exited", 0)] };
  await feed.refresh();
  assert.deepEqual(reported, ["a"]);

  // The registry keeps the finished row, so the same list must not report again.
  await feed.refresh();
  assert.deepEqual(reported, ["a"]);

  const logged = [];
  const broken = createBackgroundTaskFeed({
    list: async () => {
      throw new Error("host is down");
    },
    report: () => assert.fail("nothing can be reported from an unreadable list"),
    log: (message, extra) => logged.push({ message, extra }),
  });
  await broken.refresh();
  assert.equal(logged.length, 1);
  assert.match(logged[0].extra.error, /host is down/);
});

test("a host answer that is not a task list reports nothing and does not throw", async () => {
  const reported = [];
  const feed = createBackgroundTaskFeed({
    list: async () => ({ tasks: [{ nope: true }, "not a task"] }),
    report: (finished) => reported.push(finished.id),
  });
  await feed.refresh();
  assert.deepEqual(reported, []);
});
