import { app, BrowserWindow } from "electron";
import { APP_DISPLAY_NAME } from "@pi-desktop/shared";
import {
  defaultDataDir,
  explicitDataDir,
  hasDataDirLock,
  hasSingleInstanceLock,
} from "./installation";
import { registerPluginSchemes } from "./plugin-schemes";
import { prepareStorage } from "./storage/bootstrap";
import { showStartupSplashOnce } from "./startup-splash";

// Electron accepts protocol privileges only before `ready`. The composition
// root registers them as well, but it is imported after storage preparation and
// after the launch mark has painted, so the reservation has to happen here, at
// module evaluation, where it is guaranteed to precede ready.
registerPluginSchemes();

// The launch mark goes up the instant Electron is ready: before storage
// preparation, and long before `./index` is imported, because that module graph —
// not the window — is the slow part of a launch.
const launchMark = app.whenReady().then(() =>
  showStartupSplashOnce({ title: APP_DISPLAY_NAME }),
);

// Do not top-level-await Electron readiness: module evaluation gates the ready event.
// The full composition root is imported only after offline maintenance has finished.
// `hasDataDirLock` is decided during the import above: a launch that found a
// live owner for the data directory has already been told and is exiting, and
// must not run storage preparation against a database it does not own.
if (hasSingleInstanceLock && hasDataDirLock) {
  let booted = false;
  app.on("second-instance", () => {
    if (booted) return;
    const window = BrowserWindow.getAllWindows()[0];
    window?.show();
    window?.focus();
  });
  // `explicitDataDir` — never "we skipped the lock" — decides whether storage
  // preferences are honoured. A build that published its own release root still
  // reads the user's saved storage choice; only a caller-named directory skips it.
  void prepareStorage(defaultDataDir, explicitDataDir)
    .then(async () => {
      // The composition root blocks this thread for longer than the mark needs
      // to paint, so it is imported only once the mark is actually on screen.
      const splash = await launchMark;
      await splash?.whenPainted();
      booted = true;
      return import("./index");
    })
    .catch((error: unknown) => {
      console.error("Storage startup failed", error instanceof Error ? error.message : String(error));
      app.exit(1);
    });
}
