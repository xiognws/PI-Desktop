import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const {
  enqueuePendingSkillReview,
  takePendingSkillReviews,
  pendingSkillReviewCount,
  clearPendingSkillReviews,
} = await import("../main/runtime/skill-review-pending.ts");

const review = (overrides = {}) => ({
  outcome: "applied",
  actions: ["wrote 'x/references/a.md'"],
  createdAt: "2026-12-24T00:00:00.000Z",
  turnId: "turn-1",
  ...overrides,
});

const SESSION = "session-pending-test";
const OTHER_SESSION = "session-pending-test-other";

test("enqueue counts and take drains the queue", () => {
  clearPendingSkillReviews(SESSION);
  assert.equal(pendingSkillReviewCount(SESSION), 0);

  enqueuePendingSkillReview(SESSION, review());
  enqueuePendingSkillReview(SESSION, review({ outcome: "failed", actions: [] }));
  assert.equal(pendingSkillReviewCount(SESSION), 2);

  const taken = takePendingSkillReviews(SESSION);
  assert.equal(taken.length, 2);
  assert.deepEqual(taken.map((item) => item.outcome), ["applied", "failed"]);
  assert.equal(pendingSkillReviewCount(SESSION), 0);
  assert.deepEqual(takePendingSkillReviews(SESSION), []);
});

test("sessions are isolated and clear only drops the named session", () => {
  clearPendingSkillReviews(SESSION);
  clearPendingSkillReviews(OTHER_SESSION);
  enqueuePendingSkillReview(SESSION, review({ turnId: "a" }));
  enqueuePendingSkillReview(OTHER_SESSION, review({ turnId: "b" }));

  assert.equal(pendingSkillReviewCount(SESSION), 1);
  assert.equal(pendingSkillReviewCount(OTHER_SESSION), 1);
  assert.equal(takePendingSkillReviews(SESSION)[0].turnId, "a");
  assert.equal(pendingSkillReviewCount(OTHER_SESSION), 1);

  enqueuePendingSkillReview(SESSION, review({ turnId: "c" }));
  clearPendingSkillReviews(SESSION);
  assert.equal(pendingSkillReviewCount(SESSION), 0);
  assert.equal(pendingSkillReviewCount(OTHER_SESSION), 1);
  clearPendingSkillReviews(OTHER_SESSION);
});
