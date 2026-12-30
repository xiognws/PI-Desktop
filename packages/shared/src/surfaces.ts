/**
 * Top-level surfaces of the desktop client.
 *
 * A surface is a whole working interface — its own sidebar and main pane —
 * not a destination inside one. Chat is the home surface; AutoTest and the
 * code editor are the others, appended to this list as they ship.
 *
 * This module is the single contract: the renderer's surface registry, the
 * persisted preference and (later) any IPC that names a surface all resolve
 * through it, so an id that a build no longer knows can never reach a render
 * path. It carries no React and no DOM, which keeps it testable in Node and
 * usable from the main process.
 */

export const SURFACE_IDS = ["chat", "autotest", "editor"] as const;

export type SurfaceId = (typeof SURFACE_IDS)[number];

/** Where a launch lands when nothing valid was stored. */
export const DEFAULT_SURFACE_ID: SurfaceId = "chat";

export function isSurfaceId(value: unknown): value is SurfaceId {
  return (
    typeof value === "string" &&
    (SURFACE_IDS as readonly string[]).includes(value)
  );
}

/**
 * Which optional surfaces a build actually carries.
 *
 * A surface is more than its renderer code: AutoTest also needs a service binary
 * and a built workbench, and a build that skips both must not offer the page.
 * The main process decides this from what is on disk; the renderer only reads it.
 */
export type SurfaceCapabilities = { autotest: boolean };

/** What a build carries when nothing optional was compiled in. */
export const NO_SURFACE_CAPABILITIES: SurfaceCapabilities = {
  autotest: false,
};

/** Whether this build can open `id` at all. */
export function surfaceIsAvailable(
  id: SurfaceId,
  capabilities: SurfaceCapabilities,
): boolean {
  if (id === "autotest") return capabilities.autotest;
  return true;
}

/**
 * Resolve a stored or requested surface id.
 *
 * A retired or unknown id falls back to chat rather than rendering an empty
 * shell — the same rule `resolveSettingsTab` applies to settings tabs, and the
 * reason a downgrade after adding a surface still opens a usable window.
 *
 * Pass `capabilities` to also fall back when the build does not carry that
 * surface: a preference stored on an install with AutoTest must not open an
 * empty shell on one built without it.
 */
export function resolveSurfaceId(
  value: unknown,
  capabilities?: SurfaceCapabilities,
): SurfaceId {
  if (!isSurfaceId(value)) return DEFAULT_SURFACE_ID;
  if (capabilities && !surfaceIsAvailable(value, capabilities)) return DEFAULT_SURFACE_ID;
  return value;
}

/**
 * The AutoTest workbench's own lifecycle, as the renderer sees it.
 *
 * `status` mirrors the Python service the main process supervises; `port` is
 * the loopback port it was told to listen on, present only once ready. The
 * renderer never builds a URL of its own — it asks main to attach, and main
 * decides what is loadable.
 */
export type AutotestWorkbenchStatus = "stopped" | "starting" | "ready" | "failed";

export type AutotestWorkbenchSnapshot = {
  status: AutotestWorkbenchStatus;
  port: number | null;
  /** Why it failed, for the surface's own explanation. Empty when healthy. */
  error: string;
};
