/**
 * What the composer's environment row rotates, one line at a time.
 *
 * Every line is a local fact about this window — a control, a trigger, a drop
 * target that already exists — so rotating them costs no request and cannot
 * go stale behind a provider. The list is deliberately short: a reader who
 * waits thirty seconds should see each line once, not a tutorial.
 *
 * Why the content is local and who owns the rotation: ADR 0470.
 */
export const WAITING_HINT_KEYS = [
  "chat.waitingHints.queue",
  "chat.waitingHints.reference",
  "chat.waitingHints.commands",
  "chat.waitingHints.attach",
  "chat.waitingHints.folder",
  "chat.waitingHints.plan",
] as const;

export type WaitingHintKey = (typeof WAITING_HINT_KEYS)[number];

/**
 * Long enough to read one line at a glance, short enough that a slow request
 * shows more than one. A timer rather than a transition, so nothing here
 * depends on the frame rate.
 */
export const WAITING_HINT_ROTATION_MS = 6500;

/**
 * Whether the hint line holds the composer environment row's left slot.
 *
 * The line is resident, not a wait-time ornament: while the switch is on it
 * owns the slot whether or not a turn is running, and while it is off the
 * location and project take the slot back. Either way the row keeps one
 * height, so nothing above the composer moves when a turn starts or settles.
 * Absent means on, the same default the settings page shows as checked.
 */
export function waitingHintsEnabled(settings: { waitingHints?: boolean } | undefined): boolean {
  return settings?.waitingHints !== false;
}

/** The hint at `index`, wrapping so a stored index can never leave the list. */
export function waitingHintAt(index: number): WaitingHintKey {
  const count = WAITING_HINT_KEYS.length;
  const at = Number.isFinite(index) ? Math.floor(index) : 0;
  return WAITING_HINT_KEYS[((at % count) + count) % count];
}

/** The next hint in reading order, wrapping back to the first. */
export function nextWaitingHintIndex(index: number): number {
  const count = WAITING_HINT_KEYS.length;
  const at = Number.isFinite(index) ? Math.floor(index) : 0;
  return (((at + 1) % count) + count) % count;
}
