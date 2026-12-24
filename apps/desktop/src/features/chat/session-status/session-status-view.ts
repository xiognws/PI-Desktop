/**
 * Session-status facade: the single place that turns a session's raw signals
 * (backend run state, pending asks, plan state, queue, background/stalled
 * registries, unread outcome, and live subagent counts) into everything the
 * sidebar row paints.
 *
 * Before this module the reduction was spread across three `lib/` files and
 * an inline block in Sidebar.tsx, and the subagent "is the turn still live?"
 * answer came from whether a notification had been read — a value that flips
 * the moment a user opens the session. The facade takes the authoritative
 * run-state signal instead and exposes one pure, testable reduction.
 *
 * It deliberately reuses the three existing pure primitives
 * (sidebarSessionStatus / resolveDotState+usesNewDot / sessionStatusLabel) so
 * there is no second vocabulary for what a dot or a label means.
 */
import type { SessionDotState } from "@pi-desktop/shared";
import {
  resolveDotState,
  usesNewDot,
  type DotRenderInputs,
} from "../../../lib/sidebar-dot-resolution";
import {
  sidebarSessionStatus,
  type SidebarSessionStatus,
} from "../../../lib/sidebar-session-status";
import {
  sessionActivityLabels,
  sessionStatusLabel,
  type SessionStatusLabelText,
} from "../../../lib/session-status-label";
import type { SidebarSessionOutcome } from "../../../lib/sidebar-session-status";

/** All raw signals the sidebar needs, gathered per session. */
export interface SessionStatusSignals {
  running: boolean;
  selected: boolean;
  outcome: SidebarSessionOutcome | undefined;
  hasPendingPermission: boolean;
  hasPendingAsk: boolean;
  awaitingPlanApproval: boolean;
  hasQueuedPrompts: boolean;
  background: boolean;
  delegating: boolean;
  stalled: boolean;
  /** Live subagent count for the trailing "N subagents" word. */
  activeSubagents: number;
}

/** One session's complete display state. */
export interface SessionStatusView {
  /** Legacy nine-state mark; null means the row has no legacy glyph. */
  status: SidebarSessionStatus | null;
  /** Resolved eight-state dot, always computed. */
  dot: SessionDotState;
  /** Whether the row paints the new dot primitive. */
  newDot: boolean;
  /** Whether a leading mark is rendered at all. */
  leadDot: boolean;
  /** Trailing text (state name in words), null when the row says nothing. */
  trailingStatus: SessionStatusLabelText | null;
  /** Concurrent activity words the primary trailing word does not already say. */
  activityLabels: SessionStatusLabelText[];
  activeSubagents: number;
  /** Raw signals this view was derived from, for row-specific overrides. */
  signals: SessionStatusSignals;
}

/**
 * Reduce one session's raw signals into its display state.
 *
 * Pure: no store access, no clock, no i18n. Keeps the exact precedence of the
 * three source primitives so the gradual dot port stays visually identical.
 */
export function deriveSessionStatusView(
  input: SessionStatusSignals,
): SessionStatusView {
  const status = sidebarSessionStatus(input);
  const dotInputs: DotRenderInputs = {
    running: input.running,
    hasPendingPermission: input.hasPendingPermission,
    hasPendingAsk: input.hasPendingAsk,
    awaitingPlanApproval: input.awaitingPlanApproval,
    hasQueuedPrompts: input.hasQueuedPrompts,
    background: input.background,
    delegating: input.delegating,
    stalled: input.stalled,
    hasUnreadOutcome: input.outcome !== undefined,
  };
  const dot = resolveDotState(dotInputs);
  const newDot = usesNewDot(dotInputs);
  const leadDot = newDot || status === null;
  const trailingStatus = sessionStatusLabel({
    dot,
    status,
    activeSubagents: input.activeSubagents,
  });
  const activityLabels = sessionActivityLabels({
    trailingStatus,
    background: input.background,
    activeSubagents: input.activeSubagents,
  });
  return {
    status,
    dot,
    newDot,
    leadDot,
    trailingStatus,
    activityLabels,
    activeSubagents: input.activeSubagents,
    signals: input,
  };
}

/** Row-specific signal overrides (e.g. collaboration worker attention). */
export type SessionStatusOverrides = Partial<
  Pick<
    SessionStatusSignals,
    "running" | "selected" | "outcome" | "hasPendingPermission"
  >
>;

/** Re-derive a row's view after applying a row-specific override. */
export function applySessionStatusOverrides(
  view: SessionStatusView,
  overrides: SessionStatusOverrides,
): SessionStatusView {
  const changed = (Object.keys(overrides) as (keyof SessionStatusOverrides)[]).some(
    (key) => overrides[key] !== undefined && overrides[key] !== view.signals[key],
  );
  // An override that matches what the view already holds must keep the same
  // reference; session rows are memoised on `view`.
  if (!changed) return view;
  return deriveSessionStatusView({ ...view.signals, ...overrides });
}

/**
 * Whether a session's turn is still running. This is the authoritative signal
 * delegation liveness must use: it comes from the runtime's `runningSessions`
 * mirror, which is cleared on agent_end/error and never depends on whether a
 * notification has been read.
 */
export function isTurnLive(
  sessionId: string,
  runningSessions: Readonly<Record<string, boolean>>,
): boolean {
  return runningSessions[sessionId] === true;
}

export type { SidebarSessionOutcome };
