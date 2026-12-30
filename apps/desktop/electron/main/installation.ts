import { app, dialog } from "electron";
import { join } from "node:path";
import { homedir } from "node:os";
import { APP_ID, APP_NAME } from "@pi-desktop/shared";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import {
  adoptLegacyHomeProfile,
  applyDevelopmentUserData,
  desktopDataDir,
} from "./data-paths";
import { applyReleaseDataRoot } from "./data-root";
import { INSTALLATION_PROFILE_FILE, loadInstallationProfile } from "./installation-profile";
import { ignoreBrokenStdio } from "./logger";
import { installMainProcessErrorHandlers } from "./main-process-errors";
import { hasGpuFallbackMarker } from "./renderer-crash-loop";
import { isHardwareAccelerationDisabled } from "./gpu-preferences";
import { applyPlatformChromiumSwitches } from "./chromium-switches";
import { acquireLeaderLock } from "./instance-guard";

// Complete identity and locking synchronously, before the ready promise or any writer.
ignoreBrokenStdio();
installMainProcessErrorHandlers();
export const isDevelopmentBuild = process.env.PI_DESKTOP_DEV === "1" || !app.isPackaged;
app.setName(APP_NAME);
if (process.platform === "win32") {
  // The development Electron host auto-creates notification shortcuts under its
  // own AppUserModelID; keep them from claiming the packaged taskbar identity.
  app.setAppUserModelId(isDevelopmentBuild ? `${APP_ID}.dev` : APP_ID);
}
// A managed restart inherits the root published for children, not an explicit
// profile override. Dropped before anything reads the override below.
if (process.argv.includes("--pi-managed-storage")) delete process.env.PI_DESKTOP_DATA_DIR;
// Only an explicit override switches storage preference lookup off, and it has
// to be read before the data root below is published into the environment —
// that root belongs to the build, not to the caller.
const dataDirWasExplicit = Boolean(process.env.PI_DESKTOP_DATA_DIR?.trim());
// A packaged artifact may carry an identity of its own — `resources/installation.json`,
// written by `scripts/package-windows.mjs --installation-suffix=<name>` — so a
// second installation on this machine gets its own data root, its own `userData`
// and therefore its own single-instance lock. Read before the root below, and
// long before the lock is requested. An artifact without the file keeps the
// shipped names, which is every installation built before this existed. An
// unpackaged tree has no `resources` of its own, so it is not asked.
const installationProfile =
  app.isPackaged && process.resourcesPath
    ? loadInstallationProfile(join(process.resourcesPath, INSTALLATION_PROFILE_FILE))
    : null;
// A shipped build keeps everything it writes on a non-system drive; a checkout
// keeps its own development profile. Must run before any writer resolves a path.
const dataRoot = applyReleaseDataRoot(isDevelopmentBuild, installationProfile);
// Only when this machine has no data drive does a development build fall back
// to the app-data profile it has always used — and there the profile name is
// the only thing that ever moved, so a profile from before the rename is
// adopted instead of being silently recreated empty.
if (!dataRoot) {
  if (!installationProfile && !process.env.PI_DESKTOP_DATA_DIR?.trim()) {
    adoptLegacyHomeProfile(homedir(), isDevelopmentBuild);
  }
  applyDevelopmentUserData(app, isDevelopmentBuild);
}
export const singleInstanceRequired = !dataDirWasExplicit;
export const hasSingleInstanceLock = singleInstanceRequired ? app.requestSingleInstanceLock() : true;
export const defaultDataDir = desktopDataDir(isDevelopmentBuild);
/** True when the caller named the data directory, before the build published its own root. */
export const explicitDataDir = dataDirWasExplicit;
if (!hasSingleInstanceLock) app.quit();
// The Electron single-instance lock above only separates installations
// (`userData`), and is skipped entirely when the caller names a data
// directory, so it cannot tell whether this launch is joining a directory
// another copy already owns. host-core keeps a single-writer SQLite database
// in that directory, so the per-directory lock below runs before host-core is
// spawned and before any writer resolves a path. A launch that finds a live
// owner is told and exits; it never runs storage preparation on a database it
// does not own (`entry.ts` boots only when both locks are held).
export const instanceLockRoot = dataRoot ?? defaultDataDir;
export const hasDataDirLock = (() => {
  if (!hasSingleInstanceLock) return false; // quitting via the lock above
  const claim = acquireLeaderLock({
    dataRoot: instanceLockRoot,
    startedAt: new Date().toISOString(),
  });
  if (claim.leader) return true;
  console.warn(
    `[instance-guard] data directory already owned by pid ${claim.lock?.pid ?? "unknown"}: ${claim.path}`,
  );
  const copy = catalogs[resolveLocale(app.getLocale())].instanceGuard;
  dialog.showMessageBoxSync({
    type: "error",
    title: copy.title,
    message: copy.message,
    detail: copy.detail.replace("{{path}}", instanceLockRoot),
    buttons: [copy.ok],
    noLink: true,
  });
  app.exit(1);
  return false;
})();

// Preserve the existing Chromium accessibility crash workaround before ready.
applyPlatformChromiumSwitches(app.commandLine);
// A spent renderer crash-loop fallback (#2595) also covers manual launches;
// hardware acceleration can only be disabled before ready.
if (hasGpuFallbackMarker(app.getPath("userData"))) app.disableHardwareAcceleration();
// A persistent user opt-out (TASK-disable-hardware-acceleration) lives in the
// same user-data directory; it must also be decided before ready.
if (isHardwareAccelerationDisabled(app.getPath("userData"))) app.disableHardwareAcceleration();
