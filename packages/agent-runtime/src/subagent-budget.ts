/**
 * Parent-side delegation budget.
 *
 * A delegate that outlives its budget cannot be relied on to notice: a stuck
 * worker is exactly the one that will never run its own watchdog. The parent
 * already holds every running record, so it can read the spend and decide
 * there.
 *
 * Spend is measured as idle time — how long a record has gone without
 * activity — not as wall-clock age. A long delegation that keeps producing
 * turns is doing its job; a silent one is not. The ceiling is therefore
 * deliberately generous: it exists to catch a worker that stopped moving, not
 * to cap normal work.
 *
 * This module owns no runtime state and performs no I/O.
 */

/** How often the parent re-examines its running delegations (ADR 0480). */
export const DELEGATION_SWEEP_INTERVAL_MS = 30_000;

/** A delegation silent for this long is over budget (ADR 0480). */
export const DELEGATION_IDLE_CEILING_MS = 15 * 60_000;

const IDLE_CEILING_ENV = "PI_DELEGATION_IDLE_CEILING_MS";

/** The parts of a running delegation this module reads; `DelegationRecord` fits. */
export interface DelegationBudgetSubject {
  readonly delegationId: string;
  readonly agentName: string;
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly turns: number;
  readonly toolCalls: number;
}

export interface DelegationBudgetReport {
  readonly delegationId: string;
  readonly agentName: string;
  /** Wall-clock age of the run at `now`. */
  readonly elapsedMs: number;
  /** Time since the record last showed activity at `now`. */
  readonly idleMs: number;
  readonly turns: number;
  readonly toolCalls: number;
  /** True when the run went quiet past the ceiling and should be aborted. */
  readonly overHardCeiling: boolean;
}

/** Ceiling in force for this call: the built-in value unless env overrides it. */
function idleCeilingMs(): number {
  const raw = process.env[IDLE_CEILING_ENV]?.trim();
  if (!raw) return DELEGATION_IDLE_CEILING_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DELEGATION_IDLE_CEILING_MS;
}

/** Spend of one running delegation, and whether it has gone quiet too long. */
export function delegationBudgetReport(
  record: DelegationBudgetSubject,
  now: number = Date.now(),
): DelegationBudgetReport {
  const elapsedMs = Math.max(0, now - record.startedAt);
  const idleMs = Math.max(0, now - record.lastActivityAt);
  return {
    delegationId: record.delegationId,
    agentName: record.agentName,
    elapsedMs,
    idleMs,
    turns: record.turns,
    toolCalls: record.toolCalls,
    overHardCeiling: idleMs >= idleCeilingMs(),
  };
}
