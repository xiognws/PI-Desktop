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

/**
 * The rule that lets the supervisor act on this app's own events.
 *
 * Every thread key main creates starts with `desktop:`, so one prefix rule covers
 * the events this app produces and nothing else. It is the default, not the only
 * option: a deployment that wants narrower authority edits the list.
 */
export const DEFAULT_SUPERVISOR_RULE = "desktop:*";

/** How many workers the supervisor may run at once (the kernel clamps the same range). */
export const SUPERVISOR_MAX_WORKERS = { min: 1, max: 64, default: 4 } as const;

/**
 * A rules entry a person typed: trimmed, non-empty, and never duplicated.
 *
 * A hand-edited settings file can hold a string where the app writes an array, so a
 * string is read as its lines and commas rather than as "no rules" — silently
 * removing every rule would be the one failure mode this setting must not have.
 */
function cleanList(value: unknown): string[] {
  if (typeof value === "string") {
    return cleanList(value.split(/[\n,]/));
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    seen.add(trimmed);
  }
  return [...seen];
}

/**
 * The written rules the supervisor may act on.
 *
 * An absent setting means the default rule, not "no rules": a person who turned the
 * supervisor on asked for it to work, and an empty list would make `active` behave
 * like `observe` without saying so. An explicitly emptied list is honoured, because
 * turning rules off one by one is how a deployment narrows authority.
 */
export function resolveSupervisorRules(value: unknown): string[] {
  if (value === undefined || value === null) return [DEFAULT_SUPERVISOR_RULE];
  return cleanList(value);
}

/** People whose requests count. Empty means anyone, which is the default. */
export function resolveSupervisorActors(value: unknown): string[] {
  return cleanList(value);
}

/**
 * The worker ceiling, clamped to the range the kernel enforces. A value that is not
 * a positive integer falls back to the default instead of refusing to start.
 */
export function resolveSupervisorMaxWorkers(value: unknown): number {
  const { min, max, default: fallback } = SUPERVISOR_MAX_WORKERS;
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Whether the supervisor's watchdog runs on the app's clock (ADR 0440).
 *
 * It only exists inside an enabled supervisor, so the default is on: a person who
 * turned the supervisor on asked for it to notice a worker that stopped moving.
 * Turning it off is the "behave exactly as if this did not exist" switch.
 */
export function resolveSupervisorWatchdog(value: unknown): boolean {
  return value !== false;
}

/** Everything a policy needs from settings, resolved once. */
export type SupervisorPolicySettings = {
  rules: string[];
  actors: string[];
  maxWorkers: number;
  /** Run the watchdog on the app's clock. */
  watchdog: boolean;
};

export function supervisorPolicySettings(settings?: {
  supervisorRules?: unknown;
  supervisorActors?: unknown;
  supervisorMaxWorkers?: unknown;
  supervisorWatchdog?: unknown;
} | null): SupervisorPolicySettings {
  return {
    rules: resolveSupervisorRules(settings?.supervisorRules),
    actors: resolveSupervisorActors(settings?.supervisorActors),
    maxWorkers: resolveSupervisorMaxWorkers(settings?.supervisorMaxWorkers),
    watchdog: resolveSupervisorWatchdog(settings?.supervisorWatchdog),
  };
}

/**
 * The kernel policy for a mode, as `superagent.configure` / `superagent.policy` read
 * it. `off` configures nothing: a supervisor nobody asked for must not exist.
 */
export function supervisorPolicy(
  mode: SupervisorMode,
  settings: SupervisorPolicySettings,
): Record<string, unknown> {
  if (mode === "off") return {};
  return {
    policy: {
      autonomy: mode === "observe" ? "record_only" : "rule_allowlist",
      rules: settings.rules,
      actors: settings.actors,
    },
    maxWorkers: settings.maxWorkers,
  };
}
