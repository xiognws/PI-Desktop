/**
 * Which session the user is looking at, as main sees it.
 *
 * Main holds no renderer state, but every session switch reads the session: the
 * pane cannot paint without `session/get`. Recording that read is enough to tell
 * the event batcher which stream deserves the fast window — no extra IPC channel,
 * and nothing that depends on the renderer remembering to report a switch.
 *
 * The last read wins and it never expires. A person who sits on one session for
 * ten minutes is still watching that session, and a session that has been closed
 * simply stops emitting events.
 */
let focusedSession: string | null = null;

/** Record that the renderer just read a session — i.e. the user switched to it. */
export function noteSessionFocused(sessionId: string): void {
  const id = sessionId.trim();
  if (id === "") return;
  focusedSession = id;
}

/** The session the user is looking at, or `null` when nothing has been read yet. */
export function focusedSessionId(): string | null {
  return focusedSession;
}

/** Test seam: forget the focus. */
export function resetFocusedSession(): void {
  focusedSession = null;
}
