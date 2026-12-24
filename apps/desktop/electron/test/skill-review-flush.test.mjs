import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const { flushPendingSkillReviews } = await import("../main/runtime/skill-review-flush.ts");
const {
  enqueuePendingSkillReview,
  pendingSkillReviewCount,
  clearPendingSkillReviews,
} = await import("../main/runtime/skill-review-pending.ts");

const SESSION = "session-flush-test";

function fakeOutbox({ fail = false } = {}) {
  const entries = [];
  return {
    entries,
    async enqueue(entry) {
      if (fail) throw new Error("outbox unavailable");
      entries.push(entry);
    },
  };
}

const appliedReview = {
  outcome: "applied",
  actions: ["wrote 'x/references/a.md'"],
  actionDetails: [
    { kind: "wrote", subject: "x", file: "references/a.md" },
    { kind: "patched", subject: "y" },
  ],
  createdAt: "2026-12-24T00:00:00.000Z",
  turnId: "turn-previous",
};

const failedReview = {
  outcome: "failed",
  reason: "PROVIDER_ERROR",
  createdAt: "2026-12-24T00:01:00.000Z",
  turnId: "turn-previous",
};

test("flush enqueues one visible system message per pending review", async () => {
  clearPendingSkillReviews(SESSION);
  enqueuePendingSkillReview(SESSION, appliedReview);
  enqueuePendingSkillReview(SESSION, failedReview);

  const outbox = fakeOutbox();
  await flushPendingSkillReviews({
    sessionId: SESSION,
    turnId: "turn-next",
    persistenceOutbox: outbox,
    getHost: () => null,
  });

  assert.equal(outbox.entries.length, 2);
  for (const entry of outbox.entries) {
    assert.equal(entry.sessionId, SESSION);
    assert.equal(entry.turnId, "turn-next");
    assert.equal(entry.message.role, "system");
    assert.equal(entry.message.modelSystem, undefined);
    assert.match(entry.message.id, /^skill-review-/);
    assert.equal(entry.key, `message:${SESSION}:${entry.message.id}`);
    assert.equal(entry.message.turnId, "turn-next");
    assert.ok(entry.message.content.trim().length > 0);
    assert.doesNotMatch(entry.message.content, /chat\.skillReview/);
  }
  assert.match(outbox.entries[0].message.content, /Self-improvement review: skill 'x' wrote \(references\/a\.md\) · skill 'y' updated/);
  assert.equal(outbox.entries[1].message.content, "Skill review · failed");
  assert.equal(pendingSkillReviewCount(SESSION), 0);
});

test("empty queue enqueues nothing", async () => {
  clearPendingSkillReviews(SESSION);
  const outbox = fakeOutbox();
  await flushPendingSkillReviews({
    sessionId: SESSION,
    turnId: "turn-next",
    persistenceOutbox: outbox,
    getHost: () => null,
  });
  assert.equal(outbox.entries.length, 0);
});

test("enqueue failure restores the reviews and rethrows", async () => {
  clearPendingSkillReviews(SESSION);
  enqueuePendingSkillReview(SESSION, appliedReview);
  enqueuePendingSkillReview(SESSION, failedReview);

  const outbox = fakeOutbox({ fail: true });
  await assert.rejects(
    flushPendingSkillReviews({
      sessionId: SESSION,
      turnId: "turn-next",
      persistenceOutbox: outbox,
      getHost: () => null,
    }),
    /outbox unavailable/,
  );
  assert.equal(pendingSkillReviewCount(SESSION), 2);
  clearPendingSkillReviews(SESSION);
});
