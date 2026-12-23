/**
 * Markup for the launch icon: the app's mark, alone, while the process starts.
 *
 * The window it fills is transparent and icon-sized, so the page is only the
 * image — no name, no tagline, no progress bar. Both fades are CSS animations
 * here rather than window-level opacity driven from the main process: at launch
 * the main thread is busy importing the composition root, and a fade scheduled
 * there stays at zero until it is free — which means a window that appears not to
 * exist. The renderer paints on its own thread, so the mark arrives anyway.
 *
 * Kept free of Electron imports so it can be tested as a string, and it fetches
 * nothing: it paints before any renderer bundle, protocol, or settings read exists.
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
  body { animation: appear 160ms ease-out; }
  .mark {
    display: block; width: 96px; height: 96px;
    filter: drop-shadow(0 8px 18px ${shadow});
    /* The breath loops between the same two values so the wrap is seamless: a
       keyframe set that starts at 0 and ends at 1 snaps back to invisible once
       per cycle, which reads as the icon blinking. */
    animation: launch 1.8s ease-in-out infinite;
  }
  .mark-tile { border-radius: 22px; background: linear-gradient(135deg, #6ea8ff, #a78bfa); }
  @keyframes appear { from { opacity: 0; } to { opacity: 1; } }
  @keyframes launch {
    0%, 100% { opacity: 0.62; }
    50% { opacity: 1; }
  }
  /* Set by the main process when the shell window is about to take over. */
  :root[data-leaving="true"] .mark {
    animation: none;
    opacity: 0;
    transition: opacity 160ms ease-out;
  }
  @media (prefers-reduced-motion: reduce) {
    .mark { animation: none; opacity: 1; }
    :root[data-leaving="true"] .mark { transition: none; }
  }
</style></head>
<body>${mark}</body></html>`;
}
