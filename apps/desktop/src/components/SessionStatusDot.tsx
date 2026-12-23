/**
 * React shell for the single session-status dot primitive.
 *
 * All surfaces render THIS component so a resolved state always paints the same
 * mark. It is deliberately thin: the variant table and label contract live in
 * `session-status-dot.ts`, which is where the tests and any non-React surface
 * (status filters, folded headers) read the same answer.
 */
import type { SessionDotState } from "@pi-desktop/shared";

import {
  type DotLabels,
  sessionStatusDotView,
} from "../lib/session-status-dot";
import type { SessionStatusTone } from "../lib/session-status-label";

export interface SessionStatusDotProps {
  state: SessionDotState;
  labels: DotLabels;
  className?: string;
  color?: string | null;
  branchStem?: string;
}

export function SessionStatusDot({
  state,
  labels,
  className,
  color,
  branchStem,
}: SessionStatusDotProps) {
  const dot = sessionStatusDotView({ state, labels, className, color, branchStem });
  const dotClassName = [dot.className, className].filter(Boolean).join(" ");
  const style = dot.color ? { backgroundColor: dot.color } : undefined;

  // Keep the same DOM shape as Hermes: an outer flex wrapper (stem + dot) and
  // the dot itself. Even with no colour, idle still paints a same-size mark so
  // a session finishing cannot shift the titles under the pointer.
  return (
    <span className="session-status-dot-wrap">
      {dot.branchStem ? (
        <span aria-hidden="true" className="session-status-dot-stem">
          {dot.branchStem}
        </span>
      ) : null}
      <span
        aria-label={dot.ariaLabel}
        className={dotClassName}
        role={dot.role}
        style={style}
        title={dot.title}
      />
    </span>
  );
}

export interface SessionStatusLabelProps {
  /** The word itself, already resolved through i18n by the caller. */
  text: string;
  tone: SessionStatusTone;
}

/**
 * The trailing half of a session's status: one word after the title.
 *
 * Kept next to the dot so the two halves of "what state is this row in" have a
 * single home, and so a surface that paints the dot can also name the state
 * without inventing its own copy. The tone classes live in `sessions.css` with
 * the rest of the sidebar's tokens.
 */
export function SessionStatusLabel({ text, tone }: SessionStatusLabelProps) {
  return (
    <span className={`thread-item-status-label thread-item-status-label--${tone}`}>
      {text}
    </span>
  );
}
