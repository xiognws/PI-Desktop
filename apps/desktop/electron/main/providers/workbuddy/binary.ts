/**
 * Locate the WorkBuddy desktop application's own Electron binary.
 *
 * The vendored bridge (`resources/in-app-providers/workbuddy`) decrypts the
 * stored WorkBuddy credential by running the *application's* Electron with its
 * `electron_browser_workbuddy_storage` binding, and it only looks in
 * `%LOCALAPPDATA%\Programs\WorkBuddy` plus Windows uninstall records whose
 * candidate still looks like a complete Electron app (`WorkBuddy.exe` beside a
 * version file and `resources\app.asar`). An installation kept anywhere else —
 * `D:\Program Files\WorkBuddy` is a normal Windows habit — therefore reads as
 * "no signed-in account" and every request answers 401 `not_signed_in`, even
 * though the credential is still valid and unexpired.
 *
 * We resolve that binary here and hand it to the gateway as
 * `WORKBUDDY_ELECTRON_BIN`, which the bridge honours before running any
 * discovery of its own.
 *
 * Pure path resolution: no Electron import and no spawn, so every branch can be
 * driven by a fake filesystem and a fake uninstall registry.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** The variable the bridge reads first; also our own opt-out. */
export const WORKBUDDY_ELECTRON_BIN_ENV = "WORKBUDDY_ELECTRON_BIN";

/** `provider.windows.exeBasename` in the bridge. */
const APP_EXE = "WorkBuddy.exe";
/** Installer-relative folders that can hold the desktop app. */
const APP_FOLDERS = ["Program Files", "Program Files (x86)", "Apps"];
/** Uninstall-record roots the bridge itself consults. */
const UNINSTALL_ROOTS = [
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
];
/** Registry output is host data; bound it like the bridge does. */
const REGISTRY_OUTPUT_MAX_BYTES = 1024 * 1024;
const REGISTRY_TIMEOUT_MS = 2_000;

export type WorkBuddyBinaryProbe = {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Injected in tests; `existsSync` by default. */
  readonly exists?: (path: string) => boolean;
  /** Injected in tests; reads Windows uninstall records by default. */
  readonly readInstallLocations?: () => Promise<readonly string[]>;
};

/**
 * Folders named by the environment, cheapest and most likely first.
 *
 * A per-user install puts the app under `%LOCALAPPDATA%\Programs`; a
 * machine-wide one under `%PROGRAMFILES%` or `%ProgramW6432%`.
 */
function environmentCandidates(env: NodeJS.ProcessEnv): string[] {
  const bases = [
    env.LOCALAPPDATA?.trim(),
    env.PROGRAMFILES?.trim(),
    env.ProgramW6432?.trim(),
    env["ProgramFiles(x86)"]?.trim(),
  ];
  const out: string[] = [];
  for (const base of bases) {
    if (!base) continue;
    out.push(join(base, "Programs", "WorkBuddy", APP_EXE));
    out.push(join(base, "WorkBuddy", APP_EXE));
  }
  return out;
}

/** Every fixed drive's usual application folder. */
function driveCandidates(platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [];
  const out: string[] = [];
  for (let code = "C".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
    const root = `${String.fromCharCode(code)}:\\`;
    for (const folder of APP_FOLDERS) {
      out.push(join(root, folder, "WorkBuddy", APP_EXE));
    }
  }
  return out;
}

/**
 * Folders recorded by the installer under `InstallLocation`.
 *
 * Only a `DisplayName` that starts with `WorkBuddy` counts, so an unrelated
 * product that happens to ship the same file name is never picked up.
 */
function parseInstallLocations(output: string): string[] {
  const out: string[] = [];
  let displayName = "";
  let installLocation = "";
  const flush = () => {
    if (installLocation !== "" && /^workbuddy(\.exe)?$/iu.test(displayName.trim())) {
      out.push(join(installLocation, APP_EXE));
    }
    displayName = "";
    installLocation = "";
  };
  for (const line of output.split(/\r?\n/u)) {
    if (/^\s*HKEY_/iu.test(line)) {
      flush();
      continue;
    }
    const entry = /^\s*(DisplayName|InstallLocation)\s+REG_[A-Z_]+\s+(.*)$/u.exec(line);
    if (entry === null) continue;
    const value = entry[2].trim();
    if (entry[1] === "DisplayName") displayName = value;
    else installLocation = value;
  }
  flush();
  return out;
}

function queryUninstallRoot(root: string): Promise<string> {
  const systemRoot = process.env.SystemRoot?.trim();
  const regPath = systemRoot && systemRoot !== "" ? join(systemRoot, "System32", "reg.exe") : "reg.exe";
  return new Promise((resolve) => {
    execFile(
      regPath,
      ["query", root, "/s"],
      { maxBuffer: REGISTRY_OUTPUT_MAX_BYTES, timeout: REGISTRY_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        // A failed query is not fatal: the file-system probes above may have
        // already answered, and a missing root simply has nothing to report.
        resolve(error === null || error === undefined ? stdout : "");
      },
    );
  });
}

async function readRegistryInstallLocations(): Promise<string[]> {
  const outputs = await Promise.all(UNINSTALL_ROOTS.map(queryUninstallRoot));
  return outputs.flatMap(parseInstallLocations);
}

/**
 * The bridge's Electron binary for this machine, or `undefined` when it is not
 * installed somewhere we can attribute to WorkBuddy.
 *
 * An explicit `WORKBUDDY_ELECTRON_BIN` always wins and is never re-resolved:
 * the user's own answer must not be second-guessed.
 */
export async function resolveWorkBuddyElectronBinary(
  options: WorkBuddyBinaryProbe = {},
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;

  const configured = env[WORKBUDDY_ELECTRON_BIN_ENV]?.trim();
  if (configured !== undefined && configured !== "") return configured;
  if (platform !== "win32") return undefined;

  for (const candidate of environmentCandidates(env)) {
    if (exists(candidate)) return candidate;
  }

  // The drive sweep is a handful of stats and answers the common case — an
  // install outside the user profile — before `reg.exe` is ever spawned. The
  // uninstall records are the fallback, not the first move: a full walk of
  // three uninstall roots costs seconds, and a gateway start should not.
  for (const candidate of driveCandidates(platform)) {
    if (exists(candidate)) return candidate;
  }

  const readInstallLocations = options.readInstallLocations ?? readRegistryInstallLocations;
  for (const candidate of await readInstallLocations()) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}
