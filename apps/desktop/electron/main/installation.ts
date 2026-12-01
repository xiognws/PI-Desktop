import { app } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { APP_ID, APP_NAME } from "@pi-workspace/shared";
import { adoptLegacyHomeProfile, applyDevelopmentUserData, desktopDataDir } from "./data-paths";
import { applyReleaseDataRoot } from "./data-root";
import { ignoreBrokenStdio } from "./logger";
import { installMainProcessErrorHandlers } from "./main-process-errors";
import { instanceLaunchPolicy } from "./runtime/instance";

// Complete identity — and the single-instance decision — synchronously, before
// the ready promise or any writer.
ignoreBrokenStdio();
installMainProcessErrorHandlers();
export const isDevelopmentBuild = process.env.PI_DESKTOP_DEV === "1" || !app.isPackaged;
app.setName(APP_NAME);
// A managed restart inherits the root published for children, not an explicit
// profile override. Dropped before anything reads the override below.
if (process.argv.includes("--pi-managed-storage")) delete process.env.PI_DESKTOP_DATA_DIR;
// Only an explicit override switches storage preference lookup off, and it has
// to be read before the data root below is published into the environment —
// that root belongs to the build, not to the caller.
const dataDirWasExplicit = Boolean(process.env.PI_DESKTOP_DATA_DIR?.trim());
// A shipped build keeps everything it writes on a non-system drive; a checkout
// keeps its own development profile. Must run before any writer resolves a path.
const dataRoot = applyReleaseDataRoot(isDevelopmentBuild);
// Only when this machine has no data drive does a development build fall back
// to the app-data profile it has always used — and there the profile name is
// the only thing that ever moved, so a profile from before the rename is
// adopted instead of being silently recreated empty.
if (!dataRoot) {
  if (!process.env.PI_DESKTOP_DATA_DIR?.trim()) {
    adoptLegacyHomeProfile(homedir(), isDevelopmentBuild);
  }
  applyDevelopmentUserData(app, isDevelopmentBuild);
}
/**
 * The Windows AppUserModelID this process may claim, or nothing.
 *
 * The ID belongs to the *installed* build: NSIS writes a Start-menu shortcut
 * that carries it, and Windows renders the taskbar button — name, icon and
 * grouping — from that shortcut. An unpacked tree or the portable wrapper has no
 * such shortcut, so claiming the ID there lets any stale shortcut that also
 * carries it decide the taskbar's face. That is exactly what happened to a
 * machine whose Start menu still had an `Electron.lnk` from an old development
 * run: the packaged build showed the Electron atom and the name "Electron".
 * Without the ID Windows derives the identity from the executable, which already
 * carries the product name and icon.
 */
function windowsAppUserModelId(): string | undefined {
  if (!app.isPackaged) return undefined;
  try {
    const manifest = JSON.parse(
      readFileSync(join(app.getAppPath(), "package.json"), "utf8"),
    ) as { piDistribution?: unknown };
    return manifest.piDistribution === "installed" ? APP_ID : undefined;
  } catch {
    return undefined;
  }
}

// Windows groups taskbar buttons by app user model id. A portable build used to
// leave it unset, so the button was grouped under Electron and painted with
// Electron's icon no matter what resource the executable carried.
const windowsAumid =
  process.platform === "win32" ? (windowsAppUserModelId() ?? APP_ID) : undefined;
if (windowsAumid) app.setAppUserModelId(windowsAumid);

/**
 * Whether this launch is the only client allowed to run on this machine.
 *
 * It is not, and that is deliberate: several clients share one data directory,
 * each with its own window and its own `runtime/<pid>` slice, and one elected
 * leader owns what can only exist once per machine. The decision itself lives
 * in `runtime/instance.ts` so it can be stated and tested without Electron;
 * this module only applies it before the first writer touches the profile.
 */
export const singleInstanceRequired = instanceLaunchPolicy().singleInstanceLock;
export const hasSingleInstanceLock = singleInstanceRequired
  ? app.requestSingleInstanceLock()
  : true;
/**
 * True when the caller named the data directory itself (`PI_DESKTOP_DATA_DIR`,
 * an E2E harness, a side-by-side profile). Such a launch reads no storage
 * preferences: the directory it was handed is the answer.
 */
export const explicitDataDir = dataDirWasExplicit;
export const defaultDataDir = desktopDataDir(isDevelopmentBuild);
if (!hasSingleInstanceLock) app.quit();

// Preserve the existing Chromium accessibility crash workaround before ready.
app.commandLine.appendSwitch("disable-renderer-accessibility");
