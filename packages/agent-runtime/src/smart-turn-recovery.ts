/**
 * Recovery decision for the smart-mode worker half (ADR-0405 model pair).
 *
 * The cheap half is allowed to skip tool work, but a turn that only announces
 * the next step and then stops completes "successfully" while doing nothing.
 * `smartEscalationReason` cannot catch that shape: it reacts to tool errors and
 * step budget inside a still-running turn, and an announcing turn never issues
 * another step. This predicate is the turn-end seam for that case: hand the
 * turn to the strong half and re-run it once.
 */
export interface AbandonedSubTurnInput {
  /** Tier the turn was routed to; only the cheap half is affected. */
  tier: "sub" | "main" | undefined;
  /** An escalation binding is configured for this session. */
  hasEscalation: boolean;
  /** The turn was already handed to the strong half. */
  alreadyEscalated: boolean;
  /** A silent/progress re-run already happened for this turn. */
  alreadyAttempted: boolean;
  /** The turn ended in a provider error. */
  failed: boolean;
  /** The turn was aborted by the user. */
  aborted: boolean;
  /** The model produced no output at all (separate recovery path). */
  silentTurn: boolean;
  /** The assistant text announces forward-looking work without tool calls. */
  progressOnly: boolean;
}

export function shouldRecoverAbandonedSubTurn(input: AbandonedSubTurnInput): boolean {
  if (input.tier !== "sub") return false;
  if (!input.hasEscalation) return false;
  if (input.alreadyEscalated || input.alreadyAttempted) return false;
  if (input.failed || input.aborted || input.silentTurn) return false;
  return input.progressOnly;
}
