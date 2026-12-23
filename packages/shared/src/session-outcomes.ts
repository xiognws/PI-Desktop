import type { AppNotification } from "./types/workspace.js";

/**
 * How a turn ended, as far as a person glancing at the session list cares.
 *
 * `interrupted` is kept apart from `failed` because the two ask for different
 * reactions: a failure is something to read, while an interruption is a turn the
 * app or the user stopped — a quit, a crash, a stopped plan — that no longer
 * needs attention. Rendering both as the same red alert is what made a
 * deliberate stop look like a broken turn.
 */
export type SessionOutcome = "completed" | "failed" | "interrupted";

/**
 * Error codes that mean "this turn did not finish because something stopped it",
 * rather than "this turn failed".
 *
 * `TURN_ABORTED` comes from the turn finalizer on a user stop; `INTERRUPTED_TURN`
 * from the quit path that settles a running turn; the two plan codes from the
 * boundaries a restart crosses.
 */
const INTERRUPTED_TURN_CODES = new Set([
  "TURN_ABORTED",
  "INTERRUPTED_TURN",
  "PLAN_APPROVAL_INTERRUPTED",
  "PLAN_EXECUTION_INTERRUPTED",
]);

/**
 * Map an error code onto the two non-completed outcomes.
 *
 * `TURN_ABORTED` (the user stopped the turn by hand) is deliberately NOT an
 * outcome the row paints: callers that handle a stop drop the record instead.
 */
export function sessionOutcomeForErrorCode(
  errorCode: string | undefined | null,
): "failed" | "interrupted" {
  const code = (errorCode ?? "").trim().toUpperCase();
  return INTERRUPTED_TURN_CODES.has(code) ? "interrupted" : "failed";
}

/** The single outcome one terminal notification stands for. */
export function outcomeOfNotification(notification: AppNotification): SessionOutcome {
  if (notification.kind !== "task.failed") return "completed";
  return sessionOutcomeForErrorCode(notification.errorCode);
}

export function latestSessionOutcomes(
  notifications: AppNotification[],
): Record<string, SessionOutcome> {
  const outcomes: Record<string, SessionOutcome> = {};
  const seen = new Set<string>();

  // The host and renderer both keep notifications newest-first, so the first
  // entry per session is its latest terminal result. The badge means "a result
  // you have not looked at yet": once the notification is read — opening the
  // conversation reads it — the session gets no indicator at all.
  for (const notification of notifications) {
    if (seen.has(notification.sessionId)) continue;
    seen.add(notification.sessionId);
    if (notification.readAt) continue;
    outcomes[notification.sessionId] = outcomeOfNotification(notification);
  }

  return outcomes;
}
