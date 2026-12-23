/**
 * What the dot in front of a session title says.
 *
 * Every state a session can be in has to be one of these, and the precedence is
 * the order in {@link sidebarSessionStatus}: the dot is the only signal a user
 * watching another window gets, so a missing state reads as "nothing is
 * happening".
 */
export type SidebarSessionStatus =
  | "running"
  | "selected"
  | "completed"
  | "failed"
  | "interrupted"
  | "queued"
  | "plan"
  | "permission"
  | "ask";
/** The states that come from how a turn ended, not from what is running now. */
export type SidebarSessionOutcome = Extract<
  SidebarSessionStatus,
  "completed" | "failed" | "interrupted"
>;

export { latestSessionOutcomes, type SessionOutcome } from "@pi-desktop/shared";

export function sidebarSessionStatus({
  running,
  selected,
  outcome,
  hasPendingPermission,
  hasPendingAsk,
  awaitingPlanApproval,
  hasQueuedPrompts,
}: {
  running: boolean;
  selected: boolean;
  outcome?: SidebarSessionOutcome;
  hasPendingPermission?: boolean;
  /**
   * A question is waiting for the person, not a tool for approval.
   *
   * Both states mean the turn cannot move until someone looks, and the sidebar dot
   * is the only signal a user watching another window gets. Leaving the ask out of
   * this decision is what made a question time out while the row still said
   * "working" — so it outranks `running` for the same reason a permission does.
   */
  hasPendingAsk?: boolean;
  /**
   * A plan or goal run is paused on the user's approval: the same shape as a
   * permission prompt — the run cannot move until someone decides — and nothing
   * on the row said so before this state existed.
   */
  awaitingPlanApproval?: boolean;
  /** Prompts the user already sent that are still queued behind a turn. */
  hasQueuedPrompts?: boolean;
}): SidebarSessionStatus | null {
  // Nothing moves until a person acts.
  if (hasPendingPermission) return "permission";
  if (hasPendingAsk) return "ask";
  if (awaitingPlanApproval) return "plan";
  // Something is happening, or is about to.
  if (running) return "running";
  if (hasQueuedPrompts) return "queued";
  // Nothing is happening; the row reports where the conversation stands. A
  // settled terminal outcome is news about the conversation and is shown even
  // while the row is open: the accent ring alone cannot say "已完成" / "失败"
  // / "已中断", and hiding the result behind it is what made the sidebar look
  // like it never reported completion. `selected` is the answer only when the
  // row has no terminal outcome to report.
  if (outcome) return outcome;
  if (selected) return "selected";
  return null;
}
