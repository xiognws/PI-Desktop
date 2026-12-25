/**
 * Skill reviews reported at the end of a turn are staged here until the next
 * user prompt opens a durable turn. The renderer's toast still shows the notice
 * immediately; this queue only carries the durable transcript note, which is
 * appended before the user message so it reads as context for that turn.
 *
 * Only the Electron main process touches this Map.
 */
import type { SkillReviewActionDetail } from "@pi-desktop/shared";

export type PendingSkillReview = {
  outcome: "applied" | "skipped" | "failed";
  reason?: string;
  actions?: string[];
  actionDetails?: SkillReviewActionDetail[];
  createdAt: string;
  turnId?: string;
};

const pendingBySession = new Map<string, PendingSkillReview[]>();

export function enqueuePendingSkillReview(
  sessionId: string,
  review: PendingSkillReview,
): void {
  const queue = pendingBySession.get(sessionId);
  if (queue) queue.push(review);
  else pendingBySession.set(sessionId, [review]);
}

/** Take every staged review for a session and empty its queue. */
export function takePendingSkillReviews(sessionId: string): PendingSkillReview[] {
  const queue = pendingBySession.get(sessionId);
  if (!queue || queue.length === 0) return [];
  pendingBySession.delete(sessionId);
  return queue;
}

export function pendingSkillReviewCount(sessionId: string): number {
  return pendingBySession.get(sessionId)?.length ?? 0;
}

export function clearPendingSkillReviews(sessionId: string): void {
  pendingBySession.delete(sessionId);
}
