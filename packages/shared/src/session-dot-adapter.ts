/**
 * Adapter from PI's session-status inputs into the Hermes 8-state dot model.
 *
 * PI models nine sidebar states; Hermes models eight. This adapter is the
 * bridge that lets a caller evaluate the shared reducer (`sessionDotState`)
 * from PI's existing store fields WITHOUT changing what the sidebar renders.
 * It is a pure function so both the renderer and the tests can use the exact
 * same mapping — a second, hand-written mapping is how the two surfaces drift.
 *
 * The mapping, deliberate and lossy in the way Hermes intends:
 *   - the three "a person must act" waits (permission / ask / plan approval)
 *     fold into `needsInput` (Hermes' single amber state);
 *   - a running turn is `working`; queued prompts behind a turn are also
 *     `working` (Hermes: work about to happen is live);
 *   - a settled, unseen outcome (completed / failed / interrupted) is `unread`
 *     — the dot only says "a result you have not looked at"; the failure detail
 *     lives in the transcript, not in the dot;
 *   - the `selected` state is deliberately NOT mapped: it is a PI UI concern
 *     (the open row), not a session activity state, and Hermes has no
 *     equivalent. Callers that need it keep applying it on top.
 *   - `background`, `delegating` and `stalled` come from inputs PI has but the
 *     legacy 9-state function does not consume yet; they are optional here so
 *     the adapter works before those wires land and keeps working after.
 */

import { foldsIntoNeedsInput, type SessionDotSignals } from "./session-dot-state.js";

/** The PI inputs needed to derive a session's dot state. All optional. */
export interface SidebarDotInputs {
  awaitingPlanApproval?: boolean;
  background?: boolean;
  delegating?: boolean;
  hasPendingAsk?: boolean;
  hasPendingPermission?: boolean;
  hasQueuedPrompts?: boolean;
  /** True when the session has settled with an outcome not yet looked at. */
  hasUnreadOutcome?: boolean;
  /** True when no turn has ever run on this session. */
  isDraft?: boolean;
  running?: boolean;
  stalled?: boolean;
}

/**
 * Build the shared reducer's signal record from PI's inputs. Kept separate
 * from `sessionDotState` so a caller can inspect the folded signals, and so the
 * "a person must act" fold has one home.
 */
export function sidebarDotSignals(input: SidebarDotInputs): SessionDotSignals {
  return {
    background: input.background === true,
    delegating: input.delegating === true,
    draft: input.isDraft === true,
    needsInput: foldsIntoNeedsInput(input),
    stalled: input.stalled === true,
    unread: input.hasUnreadOutcome === true,
    // A turn running, or prompts queued behind one, is live work in Hermes.
    working: input.running === true || input.hasQueuedPrompts === true,
  };
}
