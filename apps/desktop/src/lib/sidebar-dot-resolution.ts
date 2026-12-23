/**
 * Resolve which session row renders the NEW 8-state dot primitive vs. the
 * legacy 9-state mark.
 *
 * The gradual-port rule: legacy states keep their exact existing visual. The
 * three states the legacy 9-state model cannot express — background,
 * delegating, stalled — switch to the new primitive, and so do the rows the
 * legacy mark renders NOTHING for (idle, draft): a markless row reads as broken
 * next to its neighbours, and a session settling must not make its own left
 * edge disappear. The sidebar applies that second half
 * (`leadDot = usesNewDot(...) || status === null`); this resolver answers only
 * what the 8-state model says about a row. The resolver is pure so a test can
 * feed it every combination of store signals and assert the rendered state
 * without mounting the sidebar.
 */

import {
  sessionDotState,
  sidebarDotSignals,
  type SessionDotState,
} from "@pi-desktop/shared";

export interface DotRenderInputs {
  awaitingPlanApproval?: boolean;
  background?: boolean;
  delegating?: boolean;
  hasPendingAsk?: boolean;
  hasPendingPermission?: boolean;
  hasQueuedPrompts?: boolean;
  hasUnreadOutcome?: boolean;
  isDraft?: boolean;
  running?: boolean;
  stalled?: boolean;
}

/** States that the legacy 9-state row cannot paint; they use the new dot. */
export const NEW_DOT_STATES = new Set<SessionDotState>([
  "background",
  "delegating",
  "stalled",
]);

/** The 8-state model's answer for a row, from the same signals the legacy
 * 9-state function consumes plus the new background/delegation wires. */
export function resolveDotState(input: DotRenderInputs): SessionDotState {
  return sessionDotState(sidebarDotSignals(input));
}

/** True when this row must paint the new primitive instead of the legacy mark.
 * `needs-input` outranks background in the reducer, so a session with both a
 * pending question and a live background task still shows the legacy amber
 * mark — behaviour the user already knows. Callers that must also cover the
 * rows the legacy mark leaves markless (`status === null`) OR this with that. */
export function usesNewDot(input: DotRenderInputs): boolean {
  return NEW_DOT_STATES.has(resolveDotState(input));
}
