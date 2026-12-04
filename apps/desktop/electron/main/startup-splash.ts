import { app, BrowserWindow, nativeImage, nativeTheme } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startupLaunchIconHtml } from "./startup-splash-html";

/**
 * The launch icon: the app's mark on screen while Electron starts, the frozen
 * main process builds its graph, and the first frame of the real shell is still a
 * second away.
 *
 * A transparent, icon-sized window with nothing but the mark in it — no name, no
 * progress bar. Created as the first thing the ready handler does and destroyed
 * when the shell window is actually shown. It never takes focus, never appears in
 * the taskbar, and is capped by a safety timer so a boot that fails before any
 * window exists cannot leave it on the desktop.
 */

const SIZE = 136;
/** A launch mark that outlives its launch is just a window blocking the app. */
const SAFETY_CLOSE_MS = 30_000;
/** Enough pixels for the 96px mark at 2x; keeps the inline page small. */
const ICON_PIXELS = 192;
/** Fade up on arrival and down on dismissal: the mark should not blink on or off. */
const FADE_MS = 180;
const FADE_STEP_MS = 15;

export type StartupSplash = {
  /** Destroy the window and stop listening. Idempotent. */
  close(): void;
  /**
   * Close the mark the moment the shell window is on screen. Called after the
   * main window exists: `ready-to-show` fires before `show`, and the shell is
   * revealed by its own show call, so this listens for the show rather than
   * guessing at a delay.
   */
  attachShell(shell: BrowserWindow): void;
};

/** The installed icon, resolved exactly as the taskbar and tray icon are. */
export function startupSplashIconPath(): string | undefined {
  const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build");
  const candidate = join(root, app.isPackaged ? "tray-icon.png" : "icon.png");
  return existsSync(candidate) ? candidate : undefined;
}

function iconDataUrl(path: string | undefined): string | null {
  if (!path) return null;
  try {
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return null;
    const resized = image.resize({ width: ICON_PIXELS, height: ICON_PIXELS, quality: "best" });
    return `data:image/png;base64,${resized.toPNG().toString("base64")}`;
  } catch {
    // A splash is the wrong place to report a filesystem detail: fall back to the
    // plain tile and let the shell start.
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
  let timer: NodeJS.Timeout | null = null;
  let shell: BrowserWindow | null = null;
  let onShellGone: (() => void) | null = null;

  const close = (immediate = false) => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (shell && onShellGone) {
      shell.removeListener("show", onShellGone);
      shell.removeListener("closed", onShellGone);
    }
    shell = null;
    onShellGone = null;
    if (window.isDestroyed()) return;
    // Fade out rather than vanish: the mark and the shell window are two surfaces
    // meeting in the same place, and a hard cut between them reads as a flicker.
    fade(0, () => {
      if (!window.isDestroyed()) window.destroy();
    }, immediate ? 0 : FADE_MS);
  };

  /**
   * Window-level opacity, not a CSS transition: it animates even while the
   * renderer is still parsing the page, and it is the same gesture in both
   * directions. `durationMs === 0` applies the end value at once.
   */
  function fade(to: number, done: () => void, durationMs: number) {
    if (window.isDestroyed()) {
      done();
      return;
    }
    if (durationMs <= 0) {
      window.setOpacity(to);
      done();
      return;
    }
    const steps = Math.max(1, Math.round(durationMs / FADE_STEP_MS));
    const from = to === 0 ? 1 : 0;
    let step = 0;
    const tick = setInterval(() => {
      step += 1;
      if (window.isDestroyed()) {
        clearInterval(tick);
        return;
      }
      window.setOpacity(Math.min(1, Math.max(0, from + ((to - from) * step) / steps)));
      if (step >= steps) {
        clearInterval(tick);
        done();
      }
    }, FADE_STEP_MS);
    tick.unref?.();
  }

  window.once("ready-to-show", () => {
    if (closed || window.isDestroyed()) return;
    // Centre on whichever display the window landed on, then reveal without
    // taking focus (`showInactive`, not `show`), fading up from nothing so the
    // mark arrives instead of blinking on.
    window.center();
    window.setOpacity(0);
    window.showInactive();
    fade(1, () => undefined, FADE_MS);
    log?.("startup icon shown");
  });
  window.once("closed", () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
  });
  void window.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(startupLaunchIconHtml(iconDataUrl(startupSplashIconPath()), dark))}`,
  );

  timer = setTimeout(() => {
    log?.("startup icon closed by safety timer");
    close();
  }, SAFETY_CLOSE_MS);
  timer.unref?.();

  const quitListener = () => close(true);
  app.once("before-quit", quitListener);

  return {
    close() {
      app.removeListener("before-quit", quitListener);
      close();
    },
    attachShell(next) {
      if (closed) return;
      const done = () => close();
      if (next.isDestroyed() || next.isVisible()) {
        done();
        return;
      }
      shell = next;
      onShellGone = done;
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
}): StartupSplash {
  active ??= showStartupSplash(input);
  return active;
}
