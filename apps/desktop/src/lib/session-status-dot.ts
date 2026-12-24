/**
 * SESSION STATUS DOT — the single rendering primitive for a session's status,
 * ported from Hermes (`app/chat/session-status-dot.tsx`).
 *
 * One row per state, in a `Record<SessionDotState, DotVariant>`: adding a state
 * without a label/class is a type error, never a silent fall-through to another
 * state's label. The reducer (`sessionDotState`) has already resolved priority;
 * this component does not decide which state a session is in, only how the
 * chosen one looks. That separation is the whole point — the sidebar, a pane
 * tab and a switcher render the SAME mark for the SAME resolved state.
 *
 * Port adaptation: Hermes binds Tailwind utilities to its `--ui-*` tokens; PI
 * has no such tokens. Each state therefore maps to a `session-dot--*` class,
 * whose colour/fill is defined with PI's `--ds-*` tokens in `sessions.css`.
 * Colour + fill/hollow distinguish states, never motion on the dot itself
 * (the row's arc carries "running", as in Hermes).
 */

import type { SessionDotState } from "@pi-desktop/shared";

/** A label resolver: the component stays i18n-agnostic, callers supply strings. */
export interface DotLabels {
  /** A background process (e.g. a Bash command) outlived the turn. */
  backgroundRunning: string;
  /** The parent turn ended while its subagents keep working — kept distinct
   * from a passive background process so the tooltip names the right thing. */
  delegatingSubagents: string;
  draftSession: string;
  finishedUnread: string;
  needsInput: string;
  sessionRunning: string;
  waitingForAnswer: string;
}

interface DotVariant {
  ariaLabel?: (labels: DotLabels) => string;
  className: string;
  role?: "status";
  title?: (labels: DotLabels) => string;
}

/** Semantic base class; the visual lives in sessions.css with --ds-* tokens. */
const DOT_BASE = "session-dot";

export const SESSION_DOT_VARIANTS: Record<SessionDotState, DotVariant> = {
  // Amber — a clarify/permission/ask/plan prompt blocks the turn. The one
  // "act now" colour, and the only state that needs the user.
  "needs-input": {
    ariaLabel: (l) => l.needsInput,
    className: `${DOT_BASE} session-dot--needs-input`,
    role: "status",
    title: (l) => l.waitingForAnswer,
  },
  // Accent — the turn is running; the row's arc carries the motion.
  working: {
    ariaLabel: (l) => l.sessionRunning,
    className: `${DOT_BASE} session-dot--working`,
    role: "status",
  },
  // Hollow accent — still running, but quiet for the watchdog window. Same
  // colour as working because it IS working; hollow because nothing arrives.
  stalled: {
    ariaLabel: (l) => l.sessionRunning,
    className: `${DOT_BASE} session-dot--stalled`,
    role: "status",
    title: (l) => l.sessionRunning,
  },
  // Dashed accent ring — a parent turn ended while subagents keep working.
  delegating: {
    ariaLabel: (l) => l.delegatingSubagents,
    className: `${DOT_BASE} session-dot--delegating`,
    role: "status",
    title: (l) => l.delegatingSubagents,
  },
  // Hollow muted — a background process outlived the turn.
  background: {
    ariaLabel: (l) => l.backgroundRunning,
    className: `${DOT_BASE} session-dot--background`,
    role: "status",
    title: (l) => l.backgroundRunning,
  },
  // Green — settled with something you have not looked at.
  unread: {
    ariaLabel: (l) => l.finishedUnread,
    className: `${DOT_BASE} session-dot--unread`,
    role: "status",
    title: (l) => l.finishedUnread,
  },
  // Hollow faint — nothing has ever run here.
  draft: {
    ariaLabel: (l) => l.draftSession,
    className: `${DOT_BASE} session-dot--draft`,
    title: (l) => l.draftSession,
  },
  // Smallest, faintest filled mark — settled and seen. Always some mark so a
  // finishing session cannot shift every title's left edge.
  idle: {
    className: `${DOT_BASE} session-dot--idle`,
  },
};

/** The className a surface paints for a state (for surfaces drawing their own
 * glyph, e.g. a status filter), matching what the primitive would render. */
export function sessionDotClassName(state: SessionDotState): string {
  return SESSION_DOT_VARIANTS[state].className;
}

export interface SessionStatusDotViewProps {
  state: SessionDotState;
  labels: DotLabels;
  className?: string;
  /** Idle dot inherits the project colour, as in Hermes. */
  color?: string | null;
  /** Optional TUI-style branch stem rendered before the dot. */
  branchStem?: string;
}

/**
 * The pure view. Kept as plain data-to-markup (no hooks, no store) so it can be
 * SSR-rendered in tests and reused by every surface with its own label source.
 */
export function sessionStatusDotView(props: SessionStatusDotViewProps): {
  className: string;
  ariaLabel?: string;
  role?: "status";
  title?: string;
  color?: string | null;
  branchStem?: string;
} {
  const variant = SESSION_DOT_VARIANTS[props.state];
  return {
    ariaLabel: variant.ariaLabel?.(props.labels),
    className: variant.className,
    branchStem: props.branchStem,
    color: props.state === "idle" ? props.color ?? null : null,
    role: variant.role,
    title: variant.title?.(props.labels),
  };
}
