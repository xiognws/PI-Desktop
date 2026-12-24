/**
 * The word that follows a session title in the sidebar.
 *
 * The lead mark says a session's state, but a coloured dot alone does not say
 * *which* state: two fills apart, "waiting on you" and "going wrong" read the
 * same at 6px. Hermes names the state in words on the trailing edge of the row
 * (`sidebar.row.statusWorking` / `statusNeedsYou`, `portal-row-indicator`), and
 * this is that half of the port: the dot plus one word, in front of and behind
 * the title here as there.
 *
 * The mapping is a total map per type, so a status added to either model
 * without a decision here is a type error rather than a row that says nothing.
 * Pure: the sidebar holds the strings, this holds the choice.
 */

import type { SessionDotState } from "@pi-desktop/shared";

import type { SidebarSessionStatus } from "./sidebar-session-status";

/** Colour family of the trailing word; the CSS owns the actual token. */
export type SessionStatusTone = "attention" | "brand" | "error" | "muted" | "success";

export interface SessionStatusLabelText {
  /** i18n key; every one of these already exists for the lead mark's tooltip. */
  key: string;
  /** Copy used when the catalog has no entry yet. */
  fallback: string;
  tone: SessionStatusTone;
  /** i18next interpolation values — the catalog uses double braces (`{{count}}`). */
  values?: Record<string, string | number>;
}

/**
 * One entry per legacy nine-state answer, `null` where a word would be noise.
 *
 * `selected` is null on purpose: the open row is what the main pane already
 * says by being open, and a label there would be the loudest word on the
 * quietest state.
 */
const BY_STATUS: Record<SidebarSessionStatus, SessionStatusLabelText | null> = {
  permission: {
    key: "nav.sessionPermission",
    fallback: "Waiting for your approval",
    tone: "attention",
  },
  ask: {
    key: "nav.sessionNeedsInput",
    fallback: "Waiting for your answer",
    tone: "attention",
  },
  plan: {
    key: "nav.sessionPlanApproval",
    fallback: "Waiting for plan approval",
    tone: "attention",
  },
  running: { key: "nav.sessionRunning", fallback: "In progress", tone: "brand" },
  queued: { key: "nav.sessionQueued", fallback: "Prompts queued", tone: "muted" },
  completed: { key: "nav.sessionCompleted", fallback: "Completed", tone: "success" },
  failed: { key: "nav.sessionFailed", fallback: "Failed", tone: "error" },
  interrupted: { key: "nav.sessionInterrupted", fallback: "Interrupted", tone: "muted" },
  selected: null,
};

/**
 * The states the legacy model cannot name — a turn that ended while the work
 * kept going. They outrank the legacy answer because that answer is the one
 * that had nothing to say about them: a session whose turn finished with a
 * background process still open resolves as `selected`/`idle` there.
 *
 * `delegating` is handled below, not here: its text depends on how many
 * subagents are still running, which is a runtime input, not a constant.
 * `stalled` stays "Working" — it refines a live turn, it is not a new word.
 */
const BACKGROUND_LABEL: SessionStatusLabelText = {
  key: "nav.sessionBackground",
  fallback: "Background job",
  tone: "brand",
};

const BY_DOT: Partial<Record<SessionDotState, SessionStatusLabelText>> = {
  background: BACKGROUND_LABEL,
  stalled: { key: "nav.sessionRunning", fallback: "In progress", tone: "brand" },
};

export interface SessionStatusLabelInput {
  /** The 8-state answer that paints the lead dot. */
  dot: SessionDotState;
  /** The legacy nine-state answer, or null when the row was idle. */
  status: SidebarSessionStatus | null;
  /** Running subagents still attached to this turn (the Hermes `activeSubagents`). */
  activeSubagents?: number;
}

/** What the row says after its title, or null when it says nothing. */
export function sessionStatusLabel({
  dot,
  status,
  activeSubagents = 0,
}: SessionStatusLabelInput): SessionStatusLabelText | null {
  // The one word the legacy nine-state model has no way to infer: a delegation
  // with N live workers says "N subagents", not the same "Working" as a plain
  // turn. Matches Hermes' `rowRunningStatusText` (advanced wording; PI has no
  // InterfaceMode, so there is no simple-variant to switch on).
  if (dot === "delegating") {
    return activeSubagents > 0
      ? {
          key: "nav.sessionDelegatingCount",
          fallback: `${activeSubagents} subagent${activeSubagents === 1 ? "" : "s"}`,
          tone: "brand",
          values: { count: activeSubagents },
        }
      : BACKGROUND_LABEL;
  }
  const fromDot = BY_DOT[dot];
  if (fromDot) return fromDot;
  return status ? BY_STATUS[status] : null;
}

export interface SessionActivityLabelsInput {
  /** The row's primary trailing word; activity labels that repeat it are skipped. */
  trailingStatus: SessionStatusLabelText | null;
  background: boolean;
  activeSubagents: number;
}

/**
 * Independent activity words for the work still running beside the session's
 * primary state.
 *
 * The dot and primary word can only say one thing at a time, so a live turn
 * ("Working") or a delegation ("N subagents") would otherwise hide the other
 * concurrent activity. In smart mode a main turn, background Bash tasks, and
 * delegated subagents regularly overlap, and each one is worth naming on its
 * own. The primary word keeps its slot; these fill in whatever it did not say.
 */
export function sessionActivityLabels({
  trailingStatus,
  background,
  activeSubagents,
}: SessionActivityLabelsInput): SessionStatusLabelText[] {
  const labels: SessionStatusLabelText[] = [];
  const primaryKey = trailingStatus?.key;
  if (activeSubagents > 0 && primaryKey !== "nav.sessionDelegatingCount") {
    labels.push({
      key: "nav.sessionDelegatingCount",
      fallback: `${activeSubagents} subagent${activeSubagents === 1 ? "" : "s"}`,
      tone: "brand",
      values: { count: activeSubagents },
    });
  }
  if (background && primaryKey !== BACKGROUND_LABEL.key) {
    labels.push(BACKGROUND_LABEL);
  }
  return labels;
}
