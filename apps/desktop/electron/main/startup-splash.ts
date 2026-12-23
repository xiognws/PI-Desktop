import { app, BrowserWindow, nativeImage, nativeTheme } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startupLaunchIconHtml } from "./startup-splash-html.js";

/**
 * The launch icon: the app's mark on screen while Electron starts, the frozen
 * main process builds its graph, and the first frame of the real shell is still a
 * second away.
 *
 * A transparent, icon-sized window with nothing but the mark in it — no name, no
 * progress bar. Created as the earliest point Electron allows a window and
 * destroyed when the shell window is actually shown. It never takes focus, never
 * appears in the taskbar, and is capped by a safety timer so a boot that fails
 * before any window exists cannot leave it on the desktop.
 *
 * Two rules keep it visible at all, learned the hard way: the reveal must not
 * depend on a main-thread timer (the launch blocks that thread), and it must not
 * depend on a single event (`ready-to-show` is not guaranteed for a transparent
 * window).
 */

const SIZE = 136;
/** A launch mark that outlives its launch is just a window blocking the app. */
const SAFETY_CLOSE_MS = 60_000;
/** If no reveal event arrives, show anyway: a hidden icon helps nobody. */
const REVEAL_FALLBACK_MS = 150;
/** Fade-out time owned by the page; this is only how long we wait to destroy. */
const FADE_OUT_MS = 180;
/** Enough pixels for the 96px mark at 2x; keeps the inline page small. */
const ICON_PIXELS = 192;
/**
 * Longest the launch waits for the mark's first frame before starting anyway.
 *
 * The bound exists so a renderer that never paints cannot hold the launch: it
 * is a ceiling on the wait, not a guess at how long a paint takes.
 */
const PAINT_TIMEOUT_MS = 1_500;
/**
 * Asks the page to report once it has committed a frame.
 *
 * Two `requestAnimationFrame` turns rather than one: the first callback runs
 * before that frame is presented, the second only after it has been, so the
 * promise resolves with the mark actually on screen.
 */
const PAINT_PROBE =
  "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))";

export type StartupSplash = {
  /** Destroy the window and stop listening. Idempotent. */
  close(): void;
  /**
   * Resolves once the mark is on screen, or once it is clear it never will be.
   *
   * The launch blocks this thread for longer than a frame takes, so anything
   * that has to happen before the mark is visible has to wait on this rather
   * than on a timer.
   */
  whenPainted(): Promise<void>;
  /**
   * Close the mark the moment the shell window is on screen. Called after the
   * main window exists: `ready-to-show` fires before `show`, and the shell is
   * revealed by its own show call, so this listens for the show rather than
   * guessing at a delay.
   */
  attachShell(shell: BrowserWindow): void;
};

/**
 * Candidate launch-mark icons, most specific first.
 *
 * The packaged app keeps `tray-icon.png` (cropped to the mark so it fills the
 * slot) in `resources`; a development launch reads `build/`. The extra roots
 * cover the two ways a dev launch can resolve the app path (`apps/desktop` or
 * the repository root) so the mark never falls back to the placeholder tile
 * just because the launcher's working directory differed.
 */
export function startupSplashIconPaths(): string[] {
  const roots: string[] = [];
  if (app.isPackaged) roots.push(process.resourcesPath);
  roots.push(
    join(app.getAppPath(), "build"),
    join(app.getAppPath(), "apps", "desktop", "build"),
    join(process.cwd(), "build"),
    join(process.cwd(), "apps", "desktop", "build"),
  );
  const names = ["tray-icon.png", "icon.png"];
  return [...new Set(roots)].flatMap((root) => names.map((name) => join(root, name)));
}

/** The installed icon, resolved exactly as the taskbar and tray icon are. */
export function startupSplashIconPath(): string | undefined {
  return startupSplashIconPaths().find((candidate) => existsSync(candidate));
}

function iconDataUrl(path: string | undefined): string | null {
  if (!path) return null;
  try {
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return null;
    const resized = image.resize({ width: ICON_PIXELS, height: ICON_PIXELS, quality: "best" });
    return `data:image/png;base64,${resized.toPNG().toString("base64")}`;
  } catch {
    // A launch mark is the wrong place to report a filesystem detail: fall back
    // to the gradient tile and let the shell start.
    return null;
  }
}

export function showStartupSplash({
  title,
  log,
}: {
  /** Window title for the OS; the window itself shows only the mark. */
  title: string;
  log?: (message: string, data?: Record<string, unknown>) => void;
}): StartupSplash {
  const dark = nativeTheme.shouldUseDarkColors;
  const window = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    frame: false,
    // Transparent, because the surface is the icon: a background would be a
    // second thing on screen that the user did not ask for.
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // Never take focus: the launch belongs to the app being started, and a mark
    // that steals the foreground steals it from whatever the user was doing.
    focusable: false,
    title,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
    },
  });

  let closed = false;
  let revealed = false;
  let shownLogged = false;
  let safetyTimer: NodeJS.Timeout | null = null;
  let revealTimer: NodeJS.Timeout | null = null;
  let paintTimer: NodeJS.Timeout | null = null;
  let shell: BrowserWindow | null = null;
  let onShellGone: (() => void) | null = null;
  let settlePainted: () => void = () => undefined;
  const painted = new Promise<void>((resolve) => {
    settlePainted = resolve;
  });

  const clearTimers = () => {
    if (safetyTimer) clearTimeout(safetyTimer);
    if (revealTimer) clearTimeout(revealTimer);
    if (paintTimer) clearTimeout(paintTimer);
    safetyTimer = null;
    revealTimer = null;
    paintTimer = null;
  };

  /**
   * Put the mark on screen. Opacity is set to fully on here and the fade happens
   * in the page: a fade driven from this thread would stay at zero while the
   * launch blocks it, which is a window the user cannot see.
   *
   * Every reveal event shows the window again, not just the first one. The
   * earliest show happens before the page exists, and on Windows the renderer
   * only picks up "visible" from a show that follows its load — a window that
   * was shown once, early, keeps rendering nothing and reports `hidden`. The
   * repeat is cheap and idempotent; skipping it is an icon the user never sees.
   */
  const reveal = () => {
    if (closed || window.isDestroyed()) return;
    if (!revealed) window.center();
    revealed = true;
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
    try {
      window.setOpacity(1);
    } catch {
      // Opacity is advisory here; the mark is opaque in the page anyway.
    }
    try {
      window.showInactive();
    } catch {
      try {
        window.show();
      } catch {
        // Nothing left to try: the shell still starts behind this.
      }
    }
    try {
      // The constructor's `alwaysOnTop` did not stick on Windows: the window
      // came up in the normal band, Chromium marked the covered page hidden,
      // and no frame was ever presented. Re-asserting topmost after the show is
      // what makes the mark actually paint.
      window.setAlwaysOnTop(true, "screen-saver");
    } catch {
      // Topmost is best-effort; the window is still shown.
    }
    if (!shownLogged) {
      shownLogged = true;
      log?.("startup icon shown");
    }
  };

  const close = (immediate = false) => {
    if (closed) return;
    closed = true;
    clearTimers();
    // Nothing will paint after this: a caller waiting on the first frame must
    // not wait for a window that is already gone.
    settlePainted();
    if (shell && onShellGone) {
      shell.removeListener("show", onShellGone);
      shell.removeListener("closed", onShellGone);
    }
    shell = null;
    onShellGone = null;
    if (window.isDestroyed()) return;
    const destroy = () => {
      if (!window.isDestroyed()) window.destroy();
    };
    if (immediate || !revealed) {
      destroy();
      return;
    }
    // Fade out in the page, then destroy. The renderer owns the pixels, so the
    // fade completes even if this thread is busy.
    try {
      void window.webContents.executeJavaScript("document.documentElement.dataset.leaving = 'true'").catch(() => undefined);
    } catch {
      destroy();
      return;
    }
    const timer = setTimeout(destroy, FADE_OUT_MS);
    timer.unref?.();
  };

  // Show the transparent window immediately: the page's first frame is the
  // mark, and it can only be produced while this thread is free. The listeners
  // below stay for builds where the show above is deferred.
  reveal();
  window.once("ready-to-show", reveal);
  window.webContents.once("did-finish-load", reveal);
  revealTimer = setTimeout(reveal, REVEAL_FALLBACK_MS);
  revealTimer.unref?.();

  // The mark is only really on screen once its page has presented a frame, and
  // that frame can only be produced while this thread is free — which is what
  // the caller waits on before it loads the composition root.
  window.webContents.once("did-finish-load", () => {
    if (closed || window.isDestroyed()) {
      settlePainted();
      return;
    }
    try {
      void window.webContents.executeJavaScript(PAINT_PROBE).then(settlePainted, settlePainted);
    } catch {
      settlePainted();
    }
  });
  paintTimer = setTimeout(() => {
    log?.("startup icon first frame timed out");
    settlePainted();
  }, PAINT_TIMEOUT_MS);
  paintTimer.unref?.();

  window.once("closed", () => {
    closed = true;
    clearTimers();
    settlePainted();
  });
  const iconPath = startupSplashIconPath();
  const iconUrl = iconDataUrl(iconPath);
  if (!iconUrl) {
    const detail = JSON.stringify({
      appPath: app.getAppPath(),
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      cwd: process.cwd(),
      iconPath: iconPath ?? null,
    });
    log?.("startup icon unavailable", { data: detail });
    if (!app.isPackaged) console.error(`[startup-splash] launch icon unavailable: ${detail}`);
  }
  void window
    .loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(startupLaunchIconHtml(iconUrl, dark))}`,
    )
    .catch((error: unknown) => log?.("startup icon page failed to load", { data: String(error) }));

  safetyTimer = setTimeout(() => {
    log?.("startup icon closed by safety timer");
    close();
  }, SAFETY_CLOSE_MS);
  safetyTimer.unref?.();

  const quitListener = () => close(true);
  app.once("before-quit", quitListener);

  return {
    close() {
      app.removeListener("before-quit", quitListener);
      close();
    },
    whenPainted: () => painted,
    attachShell(next) {
      if (closed) return;
      const done = () => close();
      if (next.isDestroyed() || next.isVisible()) {
        done();
        return;
      }
      shell = next;
      onShellGone = done;
      // The shell is only shown once its renderer reports the interface is up,
      // so its `show` is the hand-off: the mark fades as the window appears.
      next.once("show", done);
      next.once("closed", done);
    },
  };
}

/**
 * The launch mark is one surface per process, whoever asks for it first.
 *
 * It is created from `entry.ts` — the earliest point Electron allows a window,
 * ahead of storage preparation and long before the composition root module graph
 * is imported — and the boot path then attaches the shell window to the same
 * instance instead of opening a second one.
 */
let active: StartupSplash | null = null;

export function showStartupSplashOnce(input: {
  /** Window title for the OS; the window itself shows only the mark. */
  title: string;
  log?: (message: string, data?: Record<string, unknown>) => void;
}): StartupSplash | null {
  if (active) return active;
  try {
    active = showStartupSplash(input);
    return active;
  } catch (error: unknown) {
    // A launch mark must never be the reason a launch fails.
    input.log?.("startup icon could not be created", { data: String(error) });
    return null;
  }
}
