/**
 * Markup for the window that covers the gap between the process starting and the
 * first frame of the shell.
 *
 * Kept free of Electron imports so the page can be tested as a string. Everything
 * it needs is inline: the mark travels as a data URL and the only animation is a
 * CSS sweep, because this page is painted before any renderer bundle exists and a
 * second network or file request would be a chance to paint nothing at all.
 */

export type StartupSplashCopy = {
  /** Product name, from the locale's `app.shellName`. */
  name: string;
  /** One-line description, from `app.tagline`. */
  tagline: string;
  /** Status line, from `app.starting`. */
  starting: string;
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * `icon` is a `data:image/png;base64,…` URL, or null when the installation has no
 * readable icon — in which case the mark is a plain rounded tile, so the surface
 * still reads as the app launching rather than as a blank window.
 */
export function startupSplashHtml(copy: StartupSplashCopy, icon: string | null, dark: boolean): string {
  const palette = dark
    ? {
        background: "#141416",
        text: "#f2f2f3",
        muted: "#9b9ba3",
        faint: "#7c7c85",
        track: "rgba(255,255,255,0.12)",
        shadow: "rgba(0,0,0,0.45)",
      }
    : {
        background: "#f6f6f7",
        text: "#1a1a1c",
        muted: "#6b6b73",
        faint: "#8a8a92",
        track: "rgba(0,0,0,0.10)",
        shadow: "rgba(0,0,0,0.14)",
      };
  const mark = icon
    ? `<img class="mark" src="${icon}" alt="" draggable="false" />`
    : `<span class="mark mark-tile" aria-hidden="true"></span>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<style>
  html, body { height: 100%; margin: 0; }
  body {
    background: ${palette.background};
    color: ${palette.text};
    font: 13px/1.5 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
    -webkit-font-smoothing: antialiased;
    -webkit-user-select: none;
    user-select: none;
    overflow: hidden;
  }
  .card {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 12px; box-sizing: border-box; width: 100%; height: 100%; padding: 26px 30px;
    /* The whole surface is the drag handle: a launch window that cannot be moved
       is a window the user cannot get out from under. */
    -webkit-app-region: drag;
  }
  .mark {
    display: block; flex: none; width: 72px; height: 72px; margin-bottom: 4px;
    filter: drop-shadow(0 10px 22px ${palette.shadow});
  }
  .mark-tile {
    border-radius: 20px;
    background: linear-gradient(135deg, #6ea8ff, #a78bfa);
  }
  .name { flex: none; font-size: 15px; font-weight: 600; letter-spacing: 0.01em; }
  .tagline { flex: none; font-size: 12.5px; color: ${palette.muted}; }
  /* flex: none matters here — the card is a column flex container, and a 4px bar
     with the default shrink collapses to zero height inside it. */
  .track {
    flex: none; width: 148px; height: 4px; margin-top: 8px; border-radius: 999px;
    background: ${palette.track}; overflow: hidden;
  }
  .bar {
    display: block; width: 38%; height: 100%; border-radius: 999px;
    background: linear-gradient(90deg, #6ea8ff, #a78bfa);
    animation: sweep 1.15s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  @keyframes sweep { from { transform: translateX(-100%); } to { transform: translateX(360%); } }
  @media (prefers-reduced-motion: reduce) { .bar { animation: none; width: 100%; opacity: 0.55; } }
  .starting { flex: none; font-size: 11.5px; color: ${palette.faint}; }
</style></head>
<body>
  <main class="card" role="status" aria-live="polite" aria-busy="true">
    ${mark}
    <div class="name">${escapeHtml(copy.name)}</div>
    <div class="tagline">${escapeHtml(copy.tagline)}</div>
    <div class="track" aria-hidden="true"><span class="bar"></span></div>
    <div class="starting">${escapeHtml(copy.starting)}</div>
  </main>
</body></html>`;
}
