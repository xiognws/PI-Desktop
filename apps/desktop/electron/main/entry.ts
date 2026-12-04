import { app } from "electron";
import { defaultDataDir, explicitDataDir, hasSingleInstanceLock } from "./installation";
import { prepareStorage } from "./storage/bootstrap";
import { showStartupSplashOnce } from "./startup-splash";
import { APP_NAME } from "@pi-workspace/shared";
import {
  capturePreviousRunMarker,
  recordExitReason,
  setRunMarkerDirectory,
  startRunMarkerHeartbeat,
  writeRunMarker,
} from "./run-marker.js";

// The launch mark goes up the instant Electron is ready: before storage
// preparation, and long before `./index` is imported, because that module graph —
// not the window — is the slow part of a launch. Registered here, outside the
// storage chain, so a slow disk cannot delay the only thing on screen.
void app.whenReady().then(() => {
  showStartupSplashOnce({ title: APP_NAME });
});

// Do not top-level-await Electron readiness: module evaluation gates the ready event.
// The full composition root is imported only after offline maintenance has finished.
//
// There is no `second-instance` handler here on purpose. The installation no
// longer takes Electron's single-instance lock, so a second launch is its own
// process with its own window; Electron only ever emits `second-instance` to a
// lock holder, and that holder used to raise its window over whatever the user
// was doing. A launch is now a request for a window, not a request to focus
// somebody else's. macOS keeps its own reasonable behaviour: `activate` and
// `did-become-active` still restore a window that has none (see
// `bootstrap/app-activation.ts`).
if (hasSingleInstanceLock) {
  // The marker lives in the data directory, and the exit paths below run before
  // the composition root does, so point it there first.
  setRunMarkerDirectory(defaultDataDir);
  // Read the previous run's marker before this one overwrites it: the boot
  // verdict has no other chance to see it, and reading it afterwards would
  // judge this run's own heartbeat marker as a kill.
  capturePreviousRunMarker();
  // Write it now, and keep it beating, so a death *before* the composition root —
  // storage preparation, or a Chromium-level abort that never reaches our logger —
  // still leaves a breadcrumb. Without this the next start has nothing to read and a
  // silent startup death is indistinguishable from a run that never began.
  writeRunMarker(app.getVersion());
  startRunMarkerHeartbeat();
  // `explicitDataDir` — never "we skipped the lock" — decides whether storage
  // preferences are read. Those two questions shared one flag while the lock
  // existed, and a launch that no longer takes a lock must still honour the
  // profile the user selected.
  void prepareStorage(defaultDataDir, explicitDataDir)
    .then(() => {
      return import("./index");
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Storage startup failed", message);
      recordExitReason("storage startup failed: " + message);
      app.exit(1);
    });
}
