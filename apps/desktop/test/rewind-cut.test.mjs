/**
 * The rewind cut is the one piece of arithmetic a wrong answer would corrupt
 * history with, so it is a pure function with its own tests (ADR 0414).
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { rewindCut } = await import("../electron/main/rewind-cut.ts");

const rows = ["u1", "a1", "u2", "a2", "u3"].map((id) => ({ id }));

test("a snapshot in the middle keeps the prefix it named", () => {
  assert.deepEqual(rewindCut(rows, "a1"), { keep: 2, discarded: 3 });
});

test("the newest snapshot keeps everything and discards nothing", () => {
  assert.deepEqual(rewindCut(rows, "u3"), { keep: 5, discarded: 0 });
});

test("an empty snapshot keeps nothing: that is the first turn of a conversation", () => {
  assert.deepEqual(rewindCut(rows, undefined), { keep: 0, discarded: 5 });
  assert.deepEqual(rewindCut([], null), { keep: 0, discarded: 0 });
});

test("a snapshot whose last row is gone is refused, not rounded", () => {
  // Rounded to the nearest index would cut a different place than the snapshot
  // named, and the kernel and the durable record would disagree afterwards.
  assert.deepEqual(rewindCut(rows, "gone"), { error: "checkpoint-message-missing" });
});

test("ids are matched exactly, never by position", () => {
  const shuffled = [{ id: "x" }, { id: "u1" }, { id: "a1" }];
  assert.deepEqual(rewindCut(shuffled, "u1"), { keep: 2, discarded: 1 });
});
