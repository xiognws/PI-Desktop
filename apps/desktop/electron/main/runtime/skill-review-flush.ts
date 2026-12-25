/**
 * Flush staged skill-review summaries into the durable transcript when the next
 * user message opens a turn.
 *
 * The renderer's review toast and `SkillReviewRow` remain the live presentation;
 * these visible `system` rows ensure the same information survives a reload and
 * is part of the conversation the model sees on the following turn. They are
 * appended through `PersistenceOutbox` so SQLite stays host-owned.
 */
import { skillReviewText, type SkillReviewTranslate, type UiMessage } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { PersistenceOutbox } from "../persistence-outbox";
import {
  enqueuePendingSkillReview,
  takePendingSkillReviews,
  type PendingSkillReview,
} from "./skill-review-pending";

/**
 * Electron main has no i18n runtime, so supply the English wording from
 * `packages/i18n/src/locales/en/index.ts` (chat.skillReview*) directly. The
 * resulting message is natural language, never an i18n key.
 */
const en: SkillReviewTranslate = (key, options) => {
  const value = optionText(options, "detail")
    ? `✨ Self-improvement review: ${optionText(options, "detail")}`
    : key === "chat.skillReviewApplied"
      ? `Skill review · ${optionText(options, "count")} update`
      : key === "chat.skillReviewFailed"
        ? "Skill review · failed"
        : key === "chat.skillReviewNoLook"
          ? "Skill review · did not read the library"
          : key === "chat.skillReviewNothing"
            ? "Skill review · looked, nothing new"
            : key === "chat.skillReviewSkipped"
              ? `Skill review · skipped (${optionText(options, "reason")})`
              : key === "chat.skillReviewMemoryAction"
                ? `memory '${optionText(options, "name")}' updated`
                : key === "chat.skillReviewActionWithFile"
                  ? `skill '${optionText(options, "name")}' ${optionText(options, "verb")} (${optionText(options, "file")})`
                  : key === "chat.skillReviewAction"
                    ? `skill '${optionText(options, "name")}' ${optionText(options, "verb")}`
                    : EN_ACTION_VERB[key] ?? "";
  return value;
};

const EN_ACTION_VERB: Record<string, string> = {
  "chat.skillReviewVerbCreated": "created",
  "chat.skillReviewVerbPatched": "updated",
  "chat.skillReviewVerbWrote": "wrote",
  "chat.skillReviewVerbRemoved": "removed",
};

function optionText(options: Record<string, unknown> | undefined, name: string): string {
  const value = options?.[name];
  return value === undefined || value === null ? "" : String(value);
}

/** Stable, distinguishable id for a durable review note. */
function reviewMessageId(review: PendingSkillReview): string {
  return `skill-review-${review.createdAt}-${review.turnId ?? "turn"}`;
}

export type FlushPendingSkillReviewsOptions = {
  sessionId: string;
  turnId?: string;
  persistenceOutbox: PersistenceOutbox;
  getHost: () => HostProcess | null;
};

export async function flushPendingSkillReviews({
  sessionId,
  turnId,
  persistenceOutbox,
  getHost,
}: FlushPendingSkillReviewsOptions): Promise<void> {
  const reviews = takePendingSkillReviews(sessionId);
  if (reviews.length === 0) return;
  try {
    for (const review of reviews) {
      const message: UiMessage = {
        id: reviewMessageId(review),
        role: "system",
        content: skillReviewText(review, en),
        createdAt: review.createdAt,
        ...(turnId ? { turnId } : {}),
      };
      await persistenceOutbox.enqueue({
        key: `message:${sessionId}:${message.id}`,
        sessionId,
        message,
        turnId,
      }, getHost);
    }
  } catch (error) {
    // Never lose a review that failed to enter the outbox: put the whole batch
    // back so the next prompt can retry it in order.
    for (const review of reviews) enqueuePendingSkillReview(sessionId, review);
    throw error;
  }
}
