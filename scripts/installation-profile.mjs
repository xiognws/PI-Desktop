#!/usr/bin/env node
/**
 * The installation identity a packaged artifact can carry.
 *
 * One machine may hold two installations of this app — the copy someone runs
 * every day and a second build from another surface set. They share the data
 * root, the Electron `userData` and the single-instance lock, so starting the
 * second one hands it to the first and it exits without a window (and the
 * reverse). The names that decide this come from `DATA_IDENTIFIER`, which every
 * installation has in common; changing it in `@pi-workspace/shared` would
 * relocate the data of the installation already installed on that machine.
 *
 * So the identity is per artifact: `--installation-suffix=<name>` makes the
 * build write `resources/installation.json` naming the data folder and
 * `userData` directory it owns, and the main process adopts them at boot
 * (`apps/desktop/electron/main/installation-profile.ts`). Without the flag no
 * file is written and the artifact is byte-for-byte the build it was before.
 *
 * The file is staged in `apps/desktop/build/installation/`, which
 * `extraResources` copies into `resources/` (the entry filters to
 * `installation.json`, so the directory's `.gitkeep` never ships). The staged
 * file is removed again when the build finishes, so a later identity-less build
 * cannot inherit it.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const INSTALLATION_PROFILE_FILE = "installation.json";

/** Staging directory `apps/desktop/package.json` picks the file up from. */
export const STAGE_DIR = join(REPO, "apps", "desktop", "build", "installation");

/** The build flag this module exists for. */
export const INSTALLATION_SUFFIX_FLAG = "--installation-suffix";

/**
 * Read the identity names from the source of truth.
 *
 * `@pi-workspace/shared` is TypeScript and is not built before packaging, so the
 * two constants are read out of its source rather than duplicated here: a
 * copy would drift the moment the product is renamed, and drift here means two
 * installations quietly sharing one folder again.
 */
function identityNames() {
  const source = readFileSync(
    join(REPO, "packages", "shared", "src", "protocol.ts"),
    "utf8",
  );
  const dataIdentifier = /export const DATA_IDENTIFIER = "([^"]+)"/.exec(source);
  const appName = /export const APP_NAME = "([^"]+)"/.exec(source);
  if (!dataIdentifier || !appName) {
    throw new Error(
      "cannot read DATA_IDENTIFIER/APP_NAME from packages/shared/src/protocol.ts",
    );
  }
  return { dataIdentifier: dataIdentifier[1], appName: appName[1] };
}

/**
 * The suffix, or null when the flag is absent.
 *
 * Accepts `--installation-suffix=<name>` and `--installation-suffix <name>`. A
 * missing or blank value is an error: silently building an identity-less
 * artifact is exactly the failure this flag is meant to prevent, and the
 * artifact looks correct until someone starts it beside the other one. The value
 * is validated here, while the build has done nothing yet.
 */
export function installationSuffixFromArgs(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === INSTALLATION_SUFFIX_FLAG) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`${INSTALLATION_SUFFIX_FLAG} needs a value, e.g. --installation-suffix=surfaces`);
      }
      return normalizeInstallationSuffix(value);
    }
    if (arg.startsWith(`${INSTALLATION_SUFFIX_FLAG}=`)) {
      return normalizeInstallationSuffix(arg.slice(INSTALLATION_SUFFIX_FLAG.length + 1));
    }
  }
  return null;
}

/** Validate and normalise a suffix into the folder-name fragment it becomes. */
export function normalizeInstallationSuffix(value) {
  const suffix = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(suffix)) {
    throw new Error(
      `invalid installation suffix ${JSON.stringify(value)}: use 1-24 lowercase letters, digits or '-', starting with a letter or digit`,
    );
  }
  return suffix;
}

/**
 * The identity JSON for a suffix.
 *
 * `dataFolder` keeps the storage identifier's spelling (`PiWorkspace-surfaces`)
 * because it names a folder on the data drive; `userDataName` follows the
 * product name (`Pi-Workspace-surfaces`) because it names an Electron profile.
 */
export function installationProfileForSuffix(value) {
  const suffix = normalizeInstallationSuffix(value);
  const { dataIdentifier, appName } = identityNames();
  return {
    dataFolder: `${dataIdentifier}-${suffix}`,
    userDataName: `${appName}-${suffix}`,
  };
}

/**
 * Put the identity where `extraResources` will find it, or clear the stage.
 *
 * Always leaves the stage in a known state: a stale file from an earlier
 * suffixed build would otherwise be shipped by the next plain one.
 */
export function stageInstallationProfile(suffix, options = {}) {
  const dir = options.dir ?? STAGE_DIR;
  const file = join(dir, INSTALLATION_PROFILE_FILE);
  if (suffix === null || suffix === undefined) {
    clearStagedInstallationProfile(options);
    return null;
  }
  const profile = installationProfileForSuffix(suffix);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  return profile;
}

/** Remove a staged identity. Safe to call when nothing was staged. */
export function clearStagedInstallationProfile(options = {}) {
  rmSync(join(options.dir ?? STAGE_DIR, INSTALLATION_PROFILE_FILE), { force: true });
}
