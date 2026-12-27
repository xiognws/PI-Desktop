/**
 * Which optional surfaces this package actually carries.
 *
 * AutoTest is a second front end plus a second release binary, and a build only
 * compiles it when it is asked for (`build-pipeline --with-autotest`). The
 * renderer must not offer a page the package cannot open, so the decision is made
 * once, here, from what is on disk — not from a setting, which would let the two
 * drift apart.
 *
 * No Electron import: the same function is used by the IPC handler and by the
 * test that pins the rule.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AppFeatures } from "@pi-desktop/shared";

export type AppFeatureSources = {
  /** `<install>/resources` when packaged; nothing while developing. */
  resourcesPath?: string | null;
  /** The app directory (`apps/desktop` in a checkout), used only when developing. */
  appPath?: string | null;
  platform?: NodeJS.Platform;
};

/** The service binary's name, which is the marker a packaged build ships. */
export function engineBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "pi-autotest.exe" : "pi-autotest";
}

/**
 * AutoTest is available when its engine binary is inside the package, or — in a
 * checkout, where there is no `resources/` — when the workbench has been built.
 */
export function resolveAppFeatures(sources: AppFeatureSources = {}): AppFeatures {
  const platform = sources.platform ?? process.platform;
  const resourcesPath = sources.resourcesPath?.trim() ? sources.resourcesPath : null;
  if (resourcesPath) {
    const engine = join(resourcesPath, "autotest", engineBinaryName(platform));
    return { autotest: existsSync(engine) };
  }
  const appPath = sources.appPath?.trim() ? sources.appPath : null;
  if (appPath) {
    const workbench = join(appPath, "..", "..", "services", "autotest", "ui", "dist", "index.html");
    return { autotest: existsSync(workbench) };
  }
  return { autotest: false };
}
