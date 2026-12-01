import { app } from "electron";

export type ApplicationActivationDependencies = {
  restoreMainWindow: () => void;
  isQuitting: () => boolean;
  isApplicationBooted: () => boolean;
  hasVisibleWindow: () => boolean;
};

/** Register activation paths that restore the existing application window. */
export function registerApplicationActivation({
  restoreMainWindow,
  isQuitting,
  isApplicationBooted,
  hasVisibleWindow,
}: ApplicationActivationDependencies): void {
  app.on("activate", restoreMainWindow);

  // No `second-instance` handler: the installation runs several instances over
  // one data directory, so a launch is a new window of its own rather than a
  // request to raise an existing one. Electron only emits that event to a
  // single-instance-lock holder, which this app no longer is (see
  // `runtime/instance.ts`); keeping a listener here would only reintroduce the
  // focus-stealing behaviour the moment anyone re-enabled the lock.

  // macOS can activate the app without emitting `activate` (Cmd+Tab, App
  // Exposé, and Spotlight). Restore only when no window is visible, so opening
  // a plugin surface does not unexpectedly bring the main window forward.
  if (process.platform === "darwin") {
    app.on("did-become-active", () => {
      if (isQuitting() || !isApplicationBooted() || hasVisibleWindow()) return;
      restoreMainWindow();
    });
  }
}
