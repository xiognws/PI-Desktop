import { app, BrowserWindow, nativeImage, nativeTheme } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startupSplashHtml, type StartupSplashCopy } from "./startup-splash-html";

/**
 * The launch surface: the window a double-click has something to show in while
 * Electron starts, the frozen main process builds its graph, and the first frame
 * of the real shell is still a second away.
 *
 * It is a separate frameless window, created as the first thing the ready handler
 * does, and destroyed when the shell window is actually shown. It never takes
 * focus, never appears in the taskbar, and is capped by a safety timer so a boot
 * that fails before any window exists cannot leave it in front of the desktop.
 */

const WIDTH = 420;
const HEIGHT = 232;
/** A launch surface that outlives its launch is just a window blocking the app. */
const SAFETY_CLOSE_MS = 30_000;
/** Enough pixels for a 72px mark at 2x; keeps the inline page small. */
const ICON_PIXELS = 144;

export type StartupSplash = {
  /** Destroy the window and stop listening. Idempotent. */
  close(): void;
  /**
   * Close the splash the moment the shell window is on screen. Called after the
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
  copy,
  log,
}: {
  copy: StartupSplashCopy;
  log?: (message: string, data?: Record<string, unknown>) => void;
}): StartupSplash {
  const dark = nativeTheme.shouldUseDarkColors;
  const window = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // Never take focus: the launch belongs to the app being started, and a splash
    // that steals the foreground steals it from whatever the user was doing.
    focusable: false,
    roundedCorners: true,
    backgroundColor: dark ? "#141416" : "#f6f6f7",
    title: copy.name,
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

  const close = () => {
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
    if (!window.isDestroyed()) window.destroy();
  };

  window.once("ready-to-show", () => {
    if (closed || window.isDestroyed()) return;
    // Centre on whichever display the window landed on, then reveal without
    // taking focus (`showInactive`, not `show`).
    window.center();
    window.showInactive();
    log?.("startup splash shown");
  });
  window.once("closed", () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
  });
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(startupSplashHtml(copy, iconDataUrl(startupSplashIconPath()), dark))}`);

  timer = setTimeout(() => {
    log?.("startup splash closed by safety timer");
    close();
  }, SAFETY_CLOSE_MS);
  timer.unref?.();

  const quitListener = () => close();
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
