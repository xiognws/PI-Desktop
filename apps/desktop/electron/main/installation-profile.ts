import { readFileSync } from "node:fs";
import { DATA_IDENTIFIER } from "@pi-desktop/shared";

/**
 * The optional identity a packaged build carries for itself.
 *
 * One machine can hold several installations of this app — the copy a user
 * runs every day, and a second one built from another surface set. They must
 * not share the single-instance lock or the database, and neither may quietly
 * take the other's data. The storage names that decide this are derived from
 * `DATA_IDENTIFIER` (`data-root.ts`, `data-paths.ts`), which every build has in
 * common; changing it would relocate the data of the installs already running
 * on the machine.
 *
 * So the identity is per artifact, not per product: `scripts/package-windows.mjs
 * --installation-suffix=<name>` writes `resources/installation.json` into the
 * packaged tree, and this module reads it back at boot. The file names the data
 * drive folder and the `userData` directory this installation owns. An artifact
 * without the file keeps the shipped names exactly as before, which is what
 * every installation built before this existed relies on.
 *
 * Kept free of `electron` imports (and of `data-paths.ts`) so the naming rules
 * can be stated and tested without starting an app.
 *
 * Not to be confused with `installation-identity.ts`, which is the OAuth device
 * identity of one install and has nothing to do with storage layout.
 */
export const INSTALLATION_PROFILE_FILE = "installation.json";

export type InstallationProfile = {
  /** Folder this installation owns on the data drive, e.g. `PiWorkspace-surfaces`. */
  dataFolder: string;
  /** Name of the `userData` directory it owns, e.g. `Pi-Workspace-surfaces`. */
  userDataName: string;
};

/** Folder name a build without a profile uses. */
export const DEFAULT_DATA_FOLDER = DATA_IDENTIFIER.replace(/[^a-zA-Z0-9.-]/g, "-");

/** `userData` directory of a shipped build without a profile. */
export const DEFAULT_USER_DATA_NAME = "userdata";

/** `userData` directory of a development build (D236, ADR 0094). */
export const DEVELOPMENT_USER_DATA_NAME = "userdata-dev";

/**
 * A profile field is used as a directory name, so it has to be one: no
 * separators, no traversal, no whitespace-only value, and short enough to stay
 * a name rather than a path. A value that fails here is rejected instead of
 * being rewritten — silently "fixing" a name would split one installation's
 * data across two directories, which is the failure this feature exists to
 * avoid.
 */
function profileName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name.length === 0 || name.length > 64) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) return null;
  if (name.endsWith(".")) return null;
  return name;
}

export type InstallationProfileParse =
  | { ok: true; profile: InstallationProfile }
  | { ok: false; reason: string };

/** Read a profile out of the text of `installation.json`, or say why not. */
export function parseInstallationProfile(text: string): InstallationProfileParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "is not a JSON object" };
  }
  const candidate = parsed as Record<string, unknown>;
  const dataFolder = profileName(candidate.dataFolder);
  const userDataName = profileName(candidate.userDataName);
  const unusable = [
    dataFolder ? null : "`dataFolder`",
    userDataName ? null : "`userDataName`",
  ].filter((field): field is string => field !== null);
  if (!dataFolder || !userDataName) {
    return {
      ok: false,
      reason: `has no usable ${unusable.join(" or ")}`,
    };
  }
  return { ok: true, profile: { dataFolder, userDataName } };
}

/**
 * The identity this artifact carries, or null when it carries none.
 *
 * A missing file is the normal case for every installation built before this
 * existed, so it keeps the shipped names and says so in one line. A file that
 * exists but cannot be used is a packaging mistake: it falls back to the same
 * shipped names — starting the app matters more than where it stops counting
 * as its own installation — but it is reported as a warning, because falling
 * back silently would put a second installation back on the first one's lock
 * and database, which is exactly the collision the file is meant to prevent.
 */
export function loadInstallationProfile(
  file: string,
  io: { log?: (message: string) => void; warn?: (message: string) => void } = {},
): InstallationProfile | null {
  const log = io.log ?? console.log;
  const warn = io.warn ?? console.warn;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      log(
        `[installation] no ${INSTALLATION_PROFILE_FILE} at ${file}; using the shipped installation identity`,
      );
      return null;
    }
    warn(
      `[installation] cannot read ${file} (${
        (error as Error).message
      }); using the shipped installation identity`,
    );
    return null;
  }
  const parsed = parseInstallationProfile(text);
  if (!parsed.ok) {
    warn(
      `[installation] ${file} ${parsed.reason}; using the shipped installation identity`,
    );
    return null;
  }
  return parsed.profile;
}

/** Folder this installation owns on the data drive. */
export function installationDataFolder(profile: InstallationProfile | null): string {
  return profile?.dataFolder ?? DEFAULT_DATA_FOLDER;
}

/**
 * `userData` directory this installation owns, relative to the data root.
 *
 * The development split survives a profile: a dev host of an artifact must not
 * share the lock of that same artifact.
 */
export function installationUserDataName(
  profile: InstallationProfile | null,
  development: boolean,
): string {
  if (!profile) {
    return development ? DEVELOPMENT_USER_DATA_NAME : DEFAULT_USER_DATA_NAME;
  }
  return development ? `${profile.userDataName}-dev` : profile.userDataName;
}
