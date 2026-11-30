/**
 * Where a rewind cuts the durable record (ADR 0414).
 *
 * The kernel names its snapshot by the id of the last message it held, because
 * `restore` keeps host row ids: the id is the only thing that still means the
 * same message on both sides. A count would assume the two lists never drift,
 * and the drift is exactly what a compaction or an ageing pass creates.
 *
 * Kept pure and separate from the IPC handler so the arithmetic — and the one
 * case that must refuse — can be tested without a host process.
 */
export type RewindCut =
  | { keep: number; discarded: number }
  /** The snapshot's last row is gone: refused rather than silently cutting elsewhere. */
  | { error: "checkpoint-message-missing" };

export function rewindCut(
  rows: Array<{ id?: string }>,
  lastMessageId: string | null | undefined,
): RewindCut {
  if (!lastMessageId) {
    // A snapshot of an empty transcript: the first turn of a conversation.
    return { keep: 0, discarded: rows.length };
  }
  const index = rows.findIndex((row) => row.id === lastMessageId);
  if (index < 0) return { error: "checkpoint-message-missing" };
  const keep = index + 1;
  return { keep, discarded: Math.max(0, rows.length - keep) };
}
