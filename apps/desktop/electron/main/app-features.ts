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
 * Where the AutoTest service tree lives: `resources/autotest` inside a package,
 * `services/autotest` in a checkout.
 *
 * Resolution has to follow the caller, not the module: the main process is
 * bundler output whose directory says nothing about the repository
 * (`out/main/chunks/...` is four levels below `apps/desktop` only by accident),
 * so the app path — the one piece of information Electron already resolves
 * correctly — is the only reliable input while developing.
 */
export function resolveAutotestServiceDir(sources: AppFeatureSources = {}): string | null {
  const resourcesPath = sources.resourcesPath?.trim() ? sources.resourcesPath : null;
  if (resourcesPath) return join(resourcesPath, "autotest");
  const appPath = sources.appPath?.trim() ? sources.appPath : null;
  return appPath ? join(appPath, "..", "..", "services", "autotest") : null;
}

/**
 * AutoTest is available when its engine binary is inside the package, or — in a
 * checkout, where there is no `resources/` — when the workbench has been built.
 */
export function resolveAppFeatures(sources: AppFeatureSources = {}): AppFeatures {
  const platform = sources.platform ?? process.platform;
  const serviceDir = resolveAutotestServiceDir(sources);
  if (!serviceDir) return { autotest: false };
  const marker = sources.resourcesPath?.trim()
    ? join(serviceDir, engineBinaryName(platform))
    : join(serviceDir, "ui", "dist", "index.html");
  return { autotest: existsSync(marker) };
}
