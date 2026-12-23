/**
 * SESSION DOT STATE — the one model for what a session's title-row dot says.
 *
 * Ported from the Hermes desktop client (`store/session-dot-state.ts`). The
 * point of the port is the same as there: a session has many overlapping
 * signals (it can be running AND unread AND delegating at once), and letting
 * each surface resolve that on its own is how the sidebar, the pane tabs and
 * the switcher drift apart. One pure reducer owns the priority; every surface
 * renders the single answer it returns.
 *
 * The input is intentionally a flat record of booleans rather than a store:
 * the reducer is pure, reference-stable inputs recompute only on status edges,
 * and it is directly testable without a renderer. The renderer maps its own
 * stores into `SessionDotSignals` per row.
 *
 * Priority, strongest first (the early returns below are in this order):
 *   needs-input → working (refined by stalled) → delegating → background →
 *   unread → draft → idle.
 * A blocking prompt is the loudest because it is the only state that needs a
 * person to act. `stalled` refines `working` rather than rivalling it: the turn
 * is still authoritatively running, it has just gone quiet. This is the same
 * ordering Hermes builds by claiming weak-first and letting later claims win.
 */

/** The eight states a session dot can paint, matching Hermes one-for-one. */
export type SessionDotState =
  | "background"
  | "delegating"
  | "draft"
  | "idle"
  | "needs-input"
  | "stalled"
  | "unread"
  | "working";

/**
 * The signals a surface can know about one session. All optional so callers
 * only pass what they track; absent means false.
 *
 * `needsInput` folds the three "a person must act" waits PI models separately
 * (pending permission, pending ask, plan approval) into Hermes' single amber
 * state. `unread` is the settled-but-unseen outcome (completed/failed/
 * interrupted all read as "a result you have not looked at" from the dot's
 * point of view; the failure detail lives in the transcript).
 */
export interface SessionDotSignals {
  /** A terminal(background=true) command outlived its turn. */
  background?: boolean;
  /** No turn has ever happened on this session yet — weakest state. */
  draft?: boolean;
  /** A parent turn ended while its background subagents keep working. */
  delegating?: boolean;
  /** Nothing is happening, or it is settled and already seen. */
  idle?: boolean;
  /** A clarify / permission / ask / plan-approval is blocking the turn. */
  needsInput?: boolean;
  /** Authoritatively running, but nothing has arrived for the watchdog window. */
  stalled?: boolean;
  /** A turn finished while this window was not looking (unseen outcome). */
  unread?: boolean;
  /** A turn is running. */
  working?: boolean;
}

/**
 * Resolve one session's dot state from its signals. Later claims win, so the
 * order of the `if`s below IS the priority. `stalled` only downgrades a working
 * session (it is a refinement, never an independent claim).
 */
export function sessionDotState(signals: SessionDotSignals): SessionDotState {
  // A blocking prompt is the loudest signal — the only state that needs a person.
  if (signals.needsInput) return "needs-input";

  // The turn is running. `stalled` refines this, not rivals it.
  if (signals.working) return signals.stalled ? "stalled" : "working";

  // Async delegation: parent turn ended, children still running. Distinct from
  // a passive background process, and outranked by the live turn above.
  if (signals.delegating) return "delegating";

  // A background process outlived the turn: still open, not producing.
  if (signals.background) return "background";

  // A settled, unseen result — quieter than any live work.
  if (signals.unread) return "unread";

  // Weakest signal: nothing has happened here yet.
  if (signals.draft) return "draft";

  return "idle";
}

/**
 * Map PI's three separate "a person must act" waits onto Hermes' one
 * `needs-input` signal. Kept here so every surface folds them identically.
 */
export function foldsIntoNeedsInput(signals: {
  awaitingPlanApproval?: boolean;
  hasPendingAsk?: boolean;
  hasPendingPermission?: boolean;
}): boolean {
  return Boolean(
    signals.hasPendingPermission || signals.hasPendingAsk || signals.awaitingPlanApproval,
  );
}

/** States that mean a turn is live (brighter title; age yields to actions). */
export function sessionDotHasLiveTurn(state: SessionDotState): boolean {
  return (
    state === "background" ||
    state === "delegating" ||
    state === "stalled" ||
    state === "working" ||
    state === "needs-input"
  );
}

/** States that carry the running arc on the row. A blocking prompt drops the
 * arc — the amber dot is the louder cue and two treatments fight each other. */
export function sessionDotShowsArc(state: SessionDotState): boolean {
  return (
    state === "background" ||
    state === "delegating" ||
    state === "stalled" ||
    state === "working"
  );
}
