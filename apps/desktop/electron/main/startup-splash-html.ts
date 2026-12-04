/**
 * Markup for the launch icon: the app's mark, alone, while the process starts.
 *
 * The window it fills is transparent and icon-sized, so the page is only the
 * image — no name, no tagline, no progress bar. A slow opacity pulse says "still
 * starting" without adding anything to look at. Kept free of Electron imports so
 * it can be tested as a string, and it deliberately fetches nothing: it paints
 * before any renderer bundle, protocol, or settings read exists.
 */

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/**
 * `icon` is a `data:image/png;base64,…` URL, or null when the installation has no
 * readable icon — in which case the mark is a gradient tile, so the surface still
 * reads as the app launching rather than as nothing at all.
 */
export function startupLaunchIconHtml(icon: string | null, dark: boolean): string {
  const shadow = dark ? "rgba(0,0,0,0.5)" : "rgba(0,0,0,0.22)";
  const mark = icon
    ? `<img class="mark" src="${escapeAttribute(icon)}" alt="" draggable="false" />`
    : `<span class="mark mark-tile" aria-hidden="true"></span>`;
  return `<!doctype html>
<html><head><meta charset="utf-8" />
<style>
  html, body {
    height: 100%; margin: 0;
    /* Transparent: the window is exactly the icon, with nothing around it. */
    background: transparent;
    overflow: hidden;
    -webkit-user-select: none;
    user-select: none;
  }
  body {
    display: flex; align-items: center; justify-content: center;
    /* The icon is the drag handle: a launch mark that cannot be moved would sit
       in the way of the window it is waiting for. */
    -webkit-app-region: drag;
  }
  .mark {
    display: block; width: 96px; height: 96px;
    filter: drop-shadow(0 8px 18px ${shadow});
    animation: breathe 1.6s ease-in-out infinite;
  }
  .mark-tile { border-radius: 22px; background: linear-gradient(135deg, #6ea8ff, #a78bfa); }
  @keyframes breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.62; } }
  @media (prefers-reduced-motion: reduce) { .mark { animation: none; } }
</style></head>
<body>${mark}</body></html>`;
}
