export type SidebarSessionStatus =
  | "running"
  | "selected"
  | "completed"
  | "failed"
  | "permission"
  | "ask";
export type SidebarSessionOutcome = Extract<
  SidebarSessionStatus,
  "completed" | "failed"
>;

export { latestSessionOutcomes } from "@pi-workspace/shared";

export function sidebarSessionStatus({
  running,
  selected,
  outcome,
  hasPendingPermission,
  hasPendingAsk,
}: {
  running: boolean;
  selected: boolean;
  outcome?: "completed" | "failed";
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
}): SidebarSessionStatus | null {
  if (hasPendingPermission) return "permission";
  if (hasPendingAsk) return "ask";
  if (running) return "running";
  if (selected) return "selected";
  return outcome ?? null;
}
