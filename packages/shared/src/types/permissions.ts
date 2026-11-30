/** Shared public types grouped by the owning application domain. */
export type Risk = "low" | "medium" | "high";
export type PermissionDecision = "allow-once" | "allow-session" | "deny";
/** Permission mode (D115): how high-risk tool calls are approved.
 * `inherit` (sessions only) falls back to the global default. */
export const PERMISSION_MODES = ["inherit", "ask", "accept-edits", "auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
/** Global default: `inherit` is not meaningful at the settings level. */
export type GlobalPermissionMode = Exclude<PermissionMode, "inherit">;

/**
 * The mode a session actually runs with.
 *
 * `inherit` is a session-level value with no meaning of its own: it means "whatever the
 * global setting says". Anything that acts on the mode — the kernel deciding whether it
 * may be interrupted, a log line, a badge — has to resolve it first, or it reads
 * `inherit` as an unknown mode and gets the strictest reading.
 */
export function effectivePermissionMode(
  sessionMode: unknown,
  globalMode: unknown,
): GlobalPermissionMode {
  if (isGlobalPermissionMode(sessionMode)) return sessionMode;
  return normalizeGlobalPermissionMode(globalMode);
}

export function isGlobalPermissionMode(
  value: unknown,
): value is GlobalPermissionMode {
  return value === "ask" || value === "accept-edits" || value === "auto";
}

export function normalizeGlobalPermissionMode(
  value: unknown,
  fallback: GlobalPermissionMode = "ask",
): GlobalPermissionMode {
  return isGlobalPermissionMode(value) ? value : fallback;
}
