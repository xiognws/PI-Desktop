/**
 * Locate the WorkBuddy desktop application's own Electron binary.
 *
 * The vendored bridge (`resources/in-app-providers/workbuddy`) decrypts the
 * stored WorkBuddy credential by running the *application's* Electron with its
 * `electron_browser_workbuddy_storage` binding, and it honours the binary we
 * hand over as `WORKBUDDY_ELECTRON_BIN` before running any discovery of its own.
 * It only looks in `%LOCALAPPDATA%\Programs\WorkBuddy` plus uninstall records
 * whose candidate still looks like a complete Electron app, so an installation
 * kept anywhere else — `D:\Program Files\WorkBuddy` is a normal Windows habit —
 * reads as "no signed-in account" and every request answers 401
 * `not_signed_in`, even though the credential is still valid and unexpired.
 *
 * Resolving a path is only half of it: it has to be the *payload*. Since
 * WorkBuddy 5.12 the install root holds a small launcher (`WorkBuddy.exe`, half
 * a megabyte, no `resources\app.asar`) and the Electron app lives in
 * `versions\<version>\WorkBuddy-app.exe`. The launcher accepts `-e <script>`,
 * ignores it, prints its own `activation-log launch ...` line and exits 0, so a
 * path that merely exists yields a non-JSON "payload" and the bridge reports an
 * unusable at-rest key — which the user sees as an expired sign-in. Every
 * candidate here therefore has to prove it is the payload: `resources\app.asar`
 * sits beside it.
 *
 * Where the app *is* is answered in priority order: the explicit override, the
 * per-user and per-machine default folders, a sweep of every drive's usual app
 * folders, then the registry — the `workbuddy` deep link first (the updater
 * rewrites it whenever an install moves) and uninstall records after it.
 * Both layouts resolve: a pre-5.12 install keeps its Electron app at the root,
 * a 5.12 one keeps it in `versions\<version>` and is searched newest first.
 *
 * Pure path resolution: no Electron import and no spawn, so every branch can be
 * driven by a fake filesystem and a fake registry.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** The variable the bridge reads first; also our own opt-out. */
export const WORKBUDDY_ELECTRON_BIN_ENV = "WORKBUDDY_ELECTRON_BIN";

/** The launcher/legacy executable at the install root. */
const APP_EXE = "WorkBuddy.exe";
/** The Electron payload name inside `versions\<version>` (WorkBuddy 5.12+). */
const APP_PAYLOAD_EXE = "WorkBuddy-app.exe";
/** Installer-relative folder holding per-version payloads. */
const VERSIONS_DIR = "versions";
/** What makes a directory the app's Electron payload rather than a launcher. */
const PAYLOAD_MARKER = join("resources", "app.asar");
/** A folder under `versions\` that can hold a payload. */
const VERSION_DIR = /^\d+\.\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/u;
/** Installer-relative folders that can hold the desktop app. */
const APP_FOLDERS = ["Program Files", "Program Files (x86)", "Apps"];
/** Uninstall-record roots the bridge itself consults. */
const UNINSTALL_ROOTS = [
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
];
/**
 * Where the installer registers the `workbuddy` protocol.
 *
 * The deep link handler is the only record Windows keeps of the *current*
 * install root, and it survives an upgrade that moves the app: the installer
 * writes `[DeepLink] register protocol=workbuddy exe=<install root>\WorkBuddy.exe`
 * on every migration, while a per-machine uninstall record and the per-user
 * `%LOCALAPPDATA%\Programs` path both name roots that may no longer exist.
 */
const PROTOCOL_ROOTS = [
  "HKCU\\Software\\Classes\\workbuddy\\shell\\open\\command",
  "HKLM\\Software\\Classes\\workbuddy\\shell\\open\\command",
];
/** Registry output is host data; bound it like the bridge does. */
const REGISTRY_OUTPUT_MAX_BYTES = 1024 * 1024;
const REGISTRY_TIMEOUT_MS = 2_000;

export type WorkBuddyBinaryProbe = {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Injected in tests; `existsSync` by default. */
  readonly exists?: (path: string) => boolean;
  /** Injected in tests; lists the subdirectories of `versions\` by default. */
  readonly readDirectory?: (path: string) => readonly string[];
  /** Injected in tests; reads Windows uninstall records by default. Yields install directories. */
  readonly readInstallLocations?: () => Promise<readonly string[]>;
  /** Counts filesystem probes so the caller can log how far the search went. */
  readonly onProbe?: () => void;
};

/** The two filesystem questions this module asks, after injection. */
type FileSystem = {
  readonly exists: (path: string) => boolean;
  readonly readDirectory: (path: string) => readonly string[];
};

/**
 * Install directories named by the environment, cheapest and most likely first.
 *
 * A per-user install puts the app under `%LOCALAPPDATA%\Programs`; a
 * machine-wide one under `%PROGRAMFILES%` or `%ProgramW6432%`.
 */
function environmentRoots(env: NodeJS.ProcessEnv): string[] {
  const bases = [
    env.LOCALAPPDATA?.trim(),
    env.PROGRAMFILES?.trim(),
    env.ProgramW6432?.trim(),
    env["ProgramFiles(x86)"]?.trim(),
  ];
  const out: string[] = [];
  for (const base of bases) {
    if (!base) continue;
    out.push(join(base, "Programs", "WorkBuddy"));
    out.push(join(base, "WorkBuddy"));
  }
  return out;
}

/** Every fixed drive's usual application folder. */
function driveRoots(platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [];
  const out: string[] = [];
  for (let code = "C".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
    const root = `${String.fromCharCode(code)}:\\`;
    for (const folder of APP_FOLDERS) {
      out.push(join(root, folder, "WorkBuddy"));
    }
  }
  return out;
}

/**
 * Folders recorded by the installer under `InstallLocation`.
 *
 * Only a `DisplayName` that starts with `WorkBuddy` counts, so an unrelated
 * product that happens to ship the same file name is never picked up. Both the
 * plain record and the versioned one (`WorkBuddy 5.12.3`) are accepted.
 */
function parseInstallLocations(output: string): string[] {
  const out: string[] = [];
  let displayName = "";
  let installLocation = "";
  const flush = () => {
    const name = displayName.trim();
    if (installLocation !== "" && /^workbuddy(\s+\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?)?(\.exe)?$/iu.test(name)) {
      out.push(installLocation);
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

/**
 * The executable a `shell\\open\\command` record launches.
 *
 * A default value is `"<exe>" "%1"` (an unquoted or quoted path, sometimes
 * followed by the argument), so the exe is taken from the quote pair or from
 * the first `.exe` boundary rather than from the whole line. Nothing else in
 * the record is trusted: the caller still proves the result is a payload.
 */
function parseProtocolCommand(output: string): string | undefined {
  for (const line of output.split(/\r?\n/u)) {
    const entry = /^\s+(?:@|(?:Default))\s+REG_[A-Z0-9_]+\s*(.*)$/u.exec(line);
    const raw = (entry?.[1] ?? line).trim();
    if (!/\.exe/iu.test(raw)) continue;
    const quoted = /^"([^"]+\.exe)"/iu.exec(raw);
    if (quoted !== null) return quoted[1];
    const unquoted = /^(.+?\.exe)/iu.exec(raw);
    if (unquoted !== null) return unquoted[1].trim();
  }
  return undefined;
}

function queryRegistry(root: string): Promise<string> {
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

/**
 * Install roots named by the deep link registration, most authoritative first.
 *
 * A machine-wide install writes the protocol under HKLM and a per-user one
 * under HKCU; both spell the launcher at the install root, which is exactly the
 * directory `payloadIn` needs to look inside `versions\` for.
 */
async function readRegistryProtocolRoots(): Promise<string[]> {
  const outputs = await Promise.all(PROTOCOL_ROOTS.map(queryRegistry));
  const roots: string[] = [];
  for (const output of outputs) {
    const exe = parseProtocolCommand(output);
    if (exe !== undefined) roots.push(dirname(exe));
  }
  return roots;
}

async function readRegistryInstallLocations(): Promise<string[]> {
  const [protocol, ...uninstall] = await Promise.all([
    readRegistryProtocolRoots(),
    ...UNINSTALL_ROOTS.map(queryRegistry),
  ]);
  return [...protocol, ...uninstall.flatMap(parseInstallLocations)];
}

/** Subdirectory names; a missing or unreadable directory reads as empty. */
function readDirectoryNames(directory: string): readonly string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Newest first, so a machine carrying two payloads runs the one the app runs. */
function newestFirst(left: string, right: string): number {
  const segments = (name: string) =>
    name.split(/[.+-]/u).map((part) => (/^\d+$/u.test(part) ? Number(part) : 0));
  const a = segments(left);
  const b = segments(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (b[index] ?? 0) - (a[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The Electron payload inside one install root, or `undefined`.
 *
 * A 5.12+ layout keeps it at `versions\<version>\WorkBuddy-app.exe`; an older one
 * puts `WorkBuddy.exe` beside `resources\app.asar` at the root. Either way the
 * payload marker decides — a launcher that merely exists is not an answer.
 */
function payloadIn(installRoot: string, fileSystem: FileSystem): string | undefined {
  const versionsRoot = join(installRoot, VERSIONS_DIR);
  const versioned = fileSystem
    .readDirectory(versionsRoot)
    .filter((version) => VERSION_DIR.test(version))
    .sort(newestFirst)
    .flatMap((version) => [
      join(versionsRoot, version, APP_PAYLOAD_EXE),
      join(versionsRoot, version, APP_EXE),
    ]);
  const candidates = [...versioned, join(installRoot, APP_EXE), join(installRoot, APP_PAYLOAD_EXE)];
  for (const candidate of candidates) {
    if (fileSystem.exists(candidate) && fileSystem.exists(join(dirname(candidate), PAYLOAD_MARKER))) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * The bridge's Electron binary for this machine, or `undefined` when it is not
 * installed somewhere we can attribute to WorkBuddy.
 *
 * An explicit `WORKBUDDY_ELECTRON_BIN` always wins and is never re-resolved:
 * the user's own answer must not be second-guessed.
 */
/** The ends a search can reach, so a miss says how far it got. */
export type WorkBuddySearchOutcome = "environment" | "complete";

export type WorkBuddyBinaryLookup =
  | { readonly binary: string }
  | { readonly binary: undefined; readonly searched: WorkBuddySearchOutcome };

/**
 * Resolve the binary and, when there is none, report how far the search got.
 *
 * `environment` means not one path was probed — the platform is not Windows or
 * nothing was named to look in. `complete` means the default folders, the drive
 * sweep and the registry records were all consulted and none of them held a
 * payload, which is the difference between "installed somewhere we do not look"
 * and "not installed at all".
 */
export async function resolveWorkBuddyElectronBinaryDetailed(
  options: WorkBuddyBinaryProbe = {},
): Promise<WorkBuddyBinaryLookup> {
  let probed = false;
  const binary = await resolveWorkBuddyElectronBinary({
    ...options,
    onProbe: () => {
      probed = true;
    },
  });
  if (binary !== undefined) return { binary };
  // A miss is only "complete" when paths were really looked at; the registry is
  // reached exactly when every other source returned nothing, so a probed miss
  // includes it.
  return { binary: undefined, searched: probed ? "complete" : "environment" };
}

export async function resolveWorkBuddyElectronBinary(
  options: WorkBuddyBinaryProbe = {},
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const onProbe = options.onProbe;
  const fileSystem: FileSystem = {
    exists:
      onProbe === undefined
        ? exists
        : (path) => {
            onProbe();
            return exists(path);
          },
    readDirectory: options.readDirectory ?? readDirectoryNames,
  };

  const configured = env[WORKBUDDY_ELECTRON_BIN_ENV]?.trim();
  if (configured !== undefined && configured !== "") return configured;
  if (platform !== "win32") return undefined;

  for (const root of environmentRoots(env)) {
    const found = payloadIn(root, fileSystem);
    if (found !== undefined) return found;
  }

  // The drive sweep is a handful of stats and answers the common case — an
  // install outside the user profile — before `reg.exe` is ever spawned. The
  // deep link and uninstall records are the fallback, not the first move: a
  // full walk of five registry roots costs seconds, and a gateway start should
  // not. When they do run, the protocol record answers first — it is the root
  // the installer most recently registered, and the one an upgrade rewrites.
  for (const root of driveRoots(platform)) {
    const found = payloadIn(root, fileSystem);
    if (found !== undefined) return found;
  }

  const readInstallLocations = options.readInstallLocations ?? readRegistryInstallLocations;
  for (const root of await readInstallLocations()) {
    const found = payloadIn(root, fileSystem);
    if (found !== undefined) return found;
  }
  return undefined;
}
