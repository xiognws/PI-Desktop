/**
 * The host palette, applied to the AutoTest workbench's page.
 *
 * The workbench is a Vue application with its own design system. Its colours are
 * semantic variables in `services/autotest/ui/src/style.css` — `--surface`,
 * `--surface-2`, `--fg`, `--line`, `--accent-*` — switched by one `dark` class on
 * `<html>`. That is the seam this module uses: the surface does not restyle the
 * page, it hands it the same palette the rest of the window uses, so the second
 * interface looks like part of the product instead of an embedded web app.
 *
 * Two things are deliberately *not* touched:
 *
 * - the semantic status colours (`--danger`, `--success`, `--warn`): a failing
 *   test must stay red in both interfaces;
 * - the page's layout and components. Overriding variables cannot break markup.
 *
 * The injected values mirror `apps/desktop/src/styles/tokens.css` (charcoal gray
 * ramp, white as the accent). The accent fills stay neutral rather than the
 * shell's green: the page's own buttons are written as `text-white` on
 * `bg-accent-solid`, so a green fill would need a second ink retheme inside the
 * Vue app. They are duplicated rather than read from the renderer because this
 * page lives in another process — and
 * `apps/desktop/test/autotest-surface-theme.test.mjs` fails if the variable names
 * it sets ever stop existing on the other side.
 */

import type { RegisteredPluginTheme } from "../main/plugin-runtime";

/**
 * A theme selection for the embedded AutoTest web view.
 *
 * `light`/`dark` are the built-in bases; `plugin:<id>` carries a plugin theme
 * contributed to the client. The view only needs the resolved base, the plugin
 * id, and the CSS the client injects for that plugin theme.
 */
export type WorkbenchTheme = "light" | "dark" | `plugin:${string}`;

export type WorkbenchThemeDescriptor = {
  /** Resolved color scheme of the selection. */
  base: "light" | "dark";
  /** Plugin theme id, when the selection is a contributed theme. */
  pluginId?: string;
  /** Client palette CSS (plugin styles + variables) to overlay on the view. */
  css?: string;
};

export type WorkbenchThemeSource = {
  /** Persisted client theme preference (light/dark/system/plugin:<id>). */
  preference: unknown;
  /** The OS color scheme when `preference` is `system`. */
  systemDark: boolean;
  /** Themes registered by the plugin runtime. */
  pluginThemes?: readonly RegisteredPluginTheme[];
};

export function isWorkbenchTheme(value: unknown): value is WorkbenchTheme {
  return (
    value === "light" ||
    value === "dark" ||
    (typeof value === "string" && value.startsWith("plugin:"))
  );
}

/**
 * Resolve the client's theme preference to the selection the autotest page
 * should paint, keeping `system` as a live base so OS changes are followed
 * without a restart. A stale `plugin:` preference falls back to `system`.
 */
export function resolveWorkbenchTheme({
  preference,
  systemDark,
  pluginThemes = [],
}: WorkbenchThemeSource): WorkbenchTheme {
  if (preference === "light" || preference === "dark") return preference;
  if (
    typeof preference === "string" &&
    preference.startsWith("plugin:") &&
    pluginThemes.some((theme) => theme.id === preference)
  ) {
    return preference as WorkbenchTheme;
  }
  return systemDark ? "dark" : "light";
}

/** Extract the plugin CSS the renderer injects for a contributed theme. */
export function workbenchPluginCss(
  theme: WorkbenchTheme,
  pluginThemes: readonly RegisteredPluginTheme[] = [],
): string {
  if (!theme.startsWith("plugin:")) return "";
  const pluginTheme = pluginThemes.find((entry) => entry.id === theme);
  if (!pluginTheme) return "";
  const parts = [pluginTheme.css];
  if (pluginTheme.variablesCss) parts.push(pluginTheme.variablesCss);
  return parts.join("\n");
}

/** Resolve the theme descriptor (base + plugin CSS) for an autotest page. */
export function resolveWorkbenchThemeDescriptor(
  source: WorkbenchThemeSource,
): WorkbenchThemeDescriptor {
  const theme = resolveWorkbenchTheme(source);
  const pluginId = theme.startsWith("plugin:") ? theme : undefined;
  const pluginTheme = pluginId
    ? source.pluginThemes?.find((entry) => entry.id === pluginId)
    : undefined;
  const base = pluginTheme?.base ?? (theme === "dark" ? "dark" : "light");
  return {
    base,
    ...(pluginId ? { pluginId } : {}),
    ...(pluginId ? { css: workbenchPluginCss(theme, source.pluginThemes) } : {}),
  };
}

/**
 * Dark palette, scoped to the workbench's own `dark` class.
 *
 * Elevation follows the shell: the page sits on `--surface-2` (#141619, the
 * window's primary background) and cards/headers on `--surface` (#1d2024, the
 * raised background). Text and hairlines use the same white-alpha steps the
 * tokens define, so a card edge here reads exactly like a card edge in chat.
 */
const DARK_PALETTE = `
  --surface: #212121;
  --surface-2: #181818;
  --surface-3: #282828;
  --surface-4: #303030;
  --fg: #ffffff;
  --fg-2: rgba(255, 255, 255, 0.8);
  --fg-3: rgba(255, 255, 255, 0.7);
  --muted: rgba(255, 255, 255, 0.52);
  --muted-2: rgba(255, 255, 255, 0.38);
  --line: rgba(255, 255, 255, 0.08);
  --line-soft: rgba(255, 255, 255, 0.05);
  --line-strong: rgba(255, 255, 255, 0.14);
  --accent: #ffffff;
  --accent-solid: #303030;
  --accent-soft: #282828;
  --accent-line: rgba(255, 255, 255, 0.14);
`;

/**
 * Light palette, scoped the same way.
 *
 * The workbench's own light theme is already white-on-neutral, so this only
 * aligns it with the shell's cool-gray steps in light mode, so a light window
 * and its AutoTest surface do not differ by a cast.
 */
const LIGHT_PALETTE = `
  --surface: #ffffff;
  --surface-2: #f6f7f8;
  --surface-3: #f3f4f6;
  --surface-4: #eaedef;
  --fg: #1f2328;
  --fg-2: rgba(0, 0, 0, 0.78);
  --fg-3: rgba(0, 0, 0, 0.66);
  --muted: rgba(0, 0, 0, 0.52);
  --muted-2: rgba(0, 0, 0, 0.38);
  --line: rgba(0, 0, 0, 0.1);
  --line-soft: rgba(0, 0, 0, 0.06);
  --line-strong: rgba(0, 0, 0, 0.16);
  --accent: #1f2328;
  --accent-solid: #1f2328;
  --accent-soft: #f3f4f6;
  --accent-line: rgba(0, 0, 0, 0.16);
`;

export const WORKBENCH_THEME_CSS = `
/* Injected by the desktop shell for the AutoTest surface. */:root.dark {${DARK_PALETTE}}
:root:not(.dark) {${LIGHT_PALETTE}}
/* The pane already owns the window frame: no second page margin, and the page
   fills the rect it was given instead of reserving a viewport height. */
:root { --pi-surface-fill: 1; }
body { overflow: hidden; }

/* One window chrome, not two.
 *
 * The page was written as a standalone app: it draws its own title bar (project
 * name, theme switch, user chip) and its own left navigation. Embedded in this
 * window those duplicate the host's title bar and eat a second navigation
 * column, and the host's title bar is the one that carries the window buttons
 * and the status bar. So the page keeps only its content: the host draws the
 * top band and the menu, and drives the router in here.
 */
header.h-12,
header.h-14,
aside.w-60 {
  display: none !important;
}

/* The window has one theme control and it is the client's: the page's own switch
   sat in its bottom-right corner, next to a status bar the client already draws. */
[aria-label="主题"] {
  display: none !important;
}

/* The page's environment strip (h-7 + bg-surface-3) repeated facts the window
   shows in its own status bar, and being inside the page it pushed the content up
   by its own height. The shell draws that band for the whole window. */
.h-7.bg-surface-3 {
  display: none !important;
}
`;

/**
 * Overlay that lets the client palette (including plugin-contributed themes)
 * win over the autotest UI's own `:root.dark` / `:root:not(.dark)` defaults and
 * its local `autotest-theme` preferences. Only color tokens are remapped;
 * status colors (`--danger*`, `--success*`, `--warn*`) stay intact.
 */
export const WORKBENCH_THEME_OVERRIDE_CSS = `
html[data-pi-client-theme] {
  --surface: var(--pi-wb-surface);
  --surface-2: var(--pi-wb-surface-2);
  --surface-3: var(--pi-wb-surface-3);
  --surface-4: var(--pi-wb-surface-4);
  --fg: var(--pi-wb-fg);
  --fg-2: var(--pi-wb-fg-2);
  --fg-3: var(--pi-wb-fg-3);
  --muted: var(--pi-wb-muted);
  --muted-2: var(--pi-wb-muted-2);
  --line: var(--pi-wb-line);
  --line-soft: var(--pi-wb-line-soft);
  --line-strong: var(--pi-wb-line-strong);
  --accent: var(--pi-wb-accent);
  --accent-solid: var(--pi-wb-accent-solid);
  --accent-soft: var(--pi-wb-accent-soft);
  --accent-line: var(--pi-wb-accent-line);
}
`;

/**
 * Toggle the theme on the page and apply the client's live palette.
 *
 * Runs as an expression rather than a script tag so it can be re-applied on every
 * show: the page may have been loaded by a previous session with the other
 * theme, and `insertCSS` alone cannot flip a class. The injected style element
 * is appended last on every call so plugin CSS and the host palette override the
 * page's own theme defaults; `data-pi-client-theme` keeps the host palette
 * authoritative over the page's local `autotest-theme` switcher.
 */
export function workbenchThemeScript(
  theme: WorkbenchTheme,
  descriptor?: WorkbenchThemeDescriptor,
): string {
  const base: "light" | "dark" =
    descriptor?.base ?? (theme === "dark" ? "dark" : "light");
  const pluginId = descriptor?.pluginId ?? (theme.startsWith("plugin:") ? theme : null);
  const palette = base === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
  const payload = JSON.stringify({
    theme,
    base,
    pluginId,
    css: descriptor?.css ?? "",
    palette,
  });
  return `(() => {
  const data = ${payload};
  const root = document.documentElement;
  if (!root) return true;
  let style = document.getElementById("pi-client-theme");
  if (!style) {
    style = document.createElement("style");
    style.id = "pi-client-theme";
    (document.head || root).appendChild(style);
  } else if (style.parentNode) {
    style.parentNode.appendChild(style);
  }
  style.textContent = data.css + "\\n" + data.palette;
  root.dataset.piClientTheme = data.pluginId || data.base;
  root.dataset.piSurfaceTheme = JSON.stringify(data.theme);
  root.classList.toggle("dark", ${base === "dark" ? "true" : "false"});
  return true;
})()`;
}
