/**
 * Subagent runaway bounds (ADR 0480).
 *
 * These are enforced in code, never parsed out of task text: a delegate is
 * aborted once it spends its total tool-call or wall-clock budget, and the
 * parent runtime audits running delegations on a fixed cadence. The idle
 * watchdog lives with the run itself; this module holds the numbers and the
 * pure arithmetic so both files stay out of each other's way.
 */

export const SUBAGENT_MAX_TOOL_CALLS = 250;
export const SUBAGENT_MAX_WALL_CLOCK_MS = 30 * 60 * 1000;
/** Hard ceilings: a caller may raise the default, never remove the bound. */
export const SUBAGENT_MAX_TOOL_CALLS_CEILING = 800;
export const SUBAGENT_MAX_WALL_CLOCK_MS_CEILING = 90 * 60 * 1000;
/**
 * Tool calls left in hand before the ceiling, once the delegate is told to stop
 * exploring and write its report from what it already found. The wrap-up is a
 * nudge inside the budget, never an extension of it: the run still aborts at
 * `SUBAGENT_MAX_TOOL_CALLS`.
 */
export const BUDGET_WRAPUP_STEPS = 5;
/**
 * Tool calls between progress checkpoints (ADR 0480): at this cadence the
 * delegate must write a short progress report for the coordinating agent, so
 * a tool-only run gets a forced consolidation point and the parent sees the
 * latest state (TaskList heartbeat) while the delegation is still running.
 */
export const SUBAGENT_CHECKPOINT_STEPS = 30;

/**
 * The parent audits every running delegation on this cadence. It is a code-level
 * watchdog: the model does not have to remember to look, and a delegate that
 * outlived the hard ceiling is stopped even if its own watchdog timer never
 * fired.
 */
export const DELEGATION_SWEEP_INTERVAL_MS = 30_000;

/** Clamp a requested budget to the hard ceiling; non-positive means "default". */
export function resolveSubagentBudget(
  requested: number | undefined,
  fallback: number,
  ceiling: number,
): number {
  const value = requested !== undefined && Number.isFinite(requested) && requested > 0
    ? Math.floor(requested)
    : fallback;
  return Math.min(value, ceiling);
}

export type DelegationBudgetReport = {
  delegationId: string;
  agentName: string;
  toolCalls: number;
  elapsedMs: number;
  /** True once the run passed its own default budget, not just the ceiling. */
  overBudget: boolean;
  /** True past the absolute ceiling; the sweep terminates the run. */
  overHardCeiling: boolean;
  stoppedBySweep: boolean;
};

export type DelegationBudgetInput = {
  delegationId: string;
  agentName: string;
  toolCalls: number;
  startedAt: number;
};

/**
 * Pure budget arithmetic for one delegation, so the sweep's decision can be
 * tested without a live runtime.
 */
export function delegationBudgetReport(
  record: DelegationBudgetInput,
  now = Date.now(),
): DelegationBudgetReport {
  const elapsedMs = now - record.startedAt;
  const overBudget = record.toolCalls >= SUBAGENT_MAX_TOOL_CALLS
    || elapsedMs >= SUBAGENT_MAX_WALL_CLOCK_MS;
  const overHardCeiling = record.toolCalls >= SUBAGENT_MAX_TOOL_CALLS_CEILING
    || elapsedMs >= SUBAGENT_MAX_WALL_CLOCK_MS_CEILING;
  return {
    delegationId: record.delegationId,
    agentName: record.agentName,
    toolCalls: record.toolCalls,
    elapsedMs,
    overBudget,
    overHardCeiling,
    stoppedBySweep: overHardCeiling,
  };
}
