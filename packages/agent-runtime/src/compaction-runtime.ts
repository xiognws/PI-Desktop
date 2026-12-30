import type { ContextCompactionReason, MessageUsage } from "@pi-desktop/shared";
import type { ContextBudget } from "./context-budget.js";
import {
  automaticCompactionGate,
  type AutomaticCompactionGate,
} from "./compaction-auto-gate.js";
import {
  CompressionFailureCooldownStore,
  compressionCooldownDiagnostic,
} from "./compaction-cooldown.js";
import { TurnTokenLedger } from "./turn-token-ledger.js";

/**
 * Cooldown ladder aligned with the host's three-consecutive-failure circuit
 * breaker (#3099): the first three automatic failures are handled by the host's
 * pause diagnostics, so the time-based hold (60s -> 300s -> 900s) only starts
 * once that circuit breaker has already tripped. A successful compression
 * clears the streak.
 */
export const AUTOMATIC_FAILURE_COOLDOWN_LADDER_MS: readonly number[] = [
  0,
  0,
  0,
  60_000,
  300_000,
  900_000,
];

/**
 * Turn-scoped compaction control: the per-turn token ledger, the automatic
 * trigger gate, and the failure cooldown. Kept out of the session runtime so
 * the runtime only owns when a turn begins and when an attempt is recorded.
 */
export class RuntimeCompactionControl {
  private readonly ledger = new TurnTokenLedger();
  private readonly cooldowns = new CompressionFailureCooldownStore();
  private diagnosticCooldown?: Record<string, unknown>;

  beginTurn(turnId: string): void {
    this.ledger.beginTurn(turnId);
  }

  recordUsage(usage: MessageUsage): void {
    this.ledger.recordUsage(usage);
  }

  recordToolResult(tokens: number, ceilingTokens: number): void {
    this.ledger.recordToolResult(tokens, ceilingTokens);
  }

  decision(
    sessionId: string,
    budget: ContextBudget,
    at: number,
  ): AutomaticCompactionGate {
    return automaticCompactionGate({
      ledger: this.ledger,
      budget,
      cooldowns: this.cooldowns,
      sessionId,
      at,
    });
  }

  /** Cooldown already armed when this attempt started, for its diagnostic. */
  prepareAttempt(sessionId: string, at: number): void {
    this.diagnosticCooldown = compressionCooldownDiagnostic(
      this.cooldowns.active(sessionId, at),
    );
  }

  /**
   * Arm the automatic-compaction failure cooldown, or clear it on success.
   *
   * Only a failed *automatic* attempt arms it: a Stop during the checkpoint is
   * not a failure, and `manual` compaction is the user asking once rather than
   * the runtime retrying on its own.
   */
  recordOutcome(
    sessionId: string,
    input: {
      reason: ContextCompactionReason;
      compacted: boolean;
      aborted: boolean;
      message?: string;
      at: number;
    },
  ): void {
    if (input.compacted) {
      this.cooldowns.clear(sessionId);
      this.diagnosticCooldown = compressionCooldownDiagnostic(undefined);
      return;
    }
    if (input.reason === "manual" || input.aborted) return;
    const cooldown = this.cooldowns.recordFailure(sessionId, {
      at: input.at,
      ladder: AUTOMATIC_FAILURE_COOLDOWN_LADDER_MS,
      ...(input.message ? { error: input.message } : {}),
    });
    this.diagnosticCooldown = compressionCooldownDiagnostic(cooldown);
  }

  diagnostic(): Record<string, unknown> {
    return this.diagnosticCooldown ?? {};
  }
}

/**
 * One tool result may claim at most 90% of the safe budget in the ledger.
 *
 * The host's own ceilings are byte-based, so a fixed 8k cap made the
 * tool-result-share trigger read a quarter of reality.
 */
export function toolResultLedgerCeiling(hardLimit: number): number {
  return Math.round(hardLimit * 0.9);
}
