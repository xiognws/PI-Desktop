import { app, BrowserWindow } from "electron";
import { defaultDataDir, explicitDataDir, hasSingleInstanceLock } from "./installation";
import { prepareStorage } from "./storage/bootstrap";

// Do not top-level-await Electron readiness: module evaluation gates the ready event.
// The full composition root is imported only after offline maintenance has finished.
if (hasSingleInstanceLock) {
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
    .then(() => {
      booted = true;
      return import("./index");
    })
    .catch((error: unknown) => {
      console.error("Storage startup failed", error instanceof Error ? error.message : String(error));
      app.exit(1);
    });
}
