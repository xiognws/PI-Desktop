/**
 * Props every surface shell receives.
 *
 * The AutoTest workbench is a full-window surface: it owns its own sidebar and
 * main pane and only reads the one shell-level fact it needs from the window
 * runtime — the shortcut that toggles that sidebar. Keeping the shape this
 * narrow is deliberate: it is the whole surface contract, so the surface does
 * not grow a dependency on the rest of the shell.
 */
export type SurfaceShellProps = {
  runtime: {
    /** Keybinding that collapses/expands the surface's own sidebar. */
    sidebarToggleShortcut: string;
  };
  /** A window-level overlay (global search) is up and covers the surface. */
  overlaysOpen: boolean;
};
