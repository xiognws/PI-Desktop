/**
 * How the in-app supervisor runs (ADR 0435).
 *
 * The kernel carries a router/worker supervisor (ADR 0417 shipped the local
 * model that decides its batches), and main feeds it the app's own events. What
 * decides whether it runs at all is a person's setting, because every mode above
 * `off` spends model work and can start a real worker turn:
 *
 * - `off`: no trigger, no decision, no worker. The default, because a background
 *   supervisor nobody asked for is spent compute with nothing to show for it.
 * - `observe`: the supervisor looks and records what it would have done; nothing
 *   is dispatched. This is where a deployment calibrates its rules.
 * - `active`: a decision may start a worker. The worker is provisional — its
 *   report reads as a proposal — but its tools run for real.
 *
 * A missing or unreadable value resolves to {@link DEFAULT_SUPERVISOR_MODE}, so
 * an installation that never touched the setting behaves as if the supervisor
 * were not installed at all.
 */
export const SUPERVISOR_MODES = ["off", "observe", "active"] as const;

export type SupervisorMode = (typeof SUPERVISOR_MODES)[number];

/** Nobody asked for this supervisor: it stays out of the default path. */
export const DEFAULT_SUPERVISOR_MODE: SupervisorMode = "off";

export function isSupervisorMode(value: unknown): value is SupervisorMode {
  return typeof value === "string" && (SUPERVISOR_MODES as readonly string[]).includes(value);
}

/**
 * The mode a stored setting means. Anything the enum does not name — a value a
 * hand-edited file got wrong, `null`, a future spelling this build predates —
 * falls back to the default instead of throwing: settings are read on every
 * startup, and a supervisor must never be the reason the app fails to boot.
 */
export function resolveSupervisorMode(value: unknown): SupervisorMode {
  return isSupervisorMode(value) ? value : DEFAULT_SUPERVISOR_MODE;
}
