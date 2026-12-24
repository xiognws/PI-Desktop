/**
 * The git this installation ships, resolved without touching the user's PATH.
 *
 * ADR 0475 made "the app's own git first" the rule for worktrees and the file
 * manager. The main-process clone path and the Autotest backend need the same
 * answer, so the lookup lives here instead of being copied into each caller.
 *
 * The directory matters as much as the executable: git finds its transport
 * helpers (`git-remote-https`, `git-upload-pack`, …) on its exec-path, which in
 * MinGit is the `usr/bin` directory beside `git.exe`. Spawning the executable
 * alone works for local commands and silently breaks HTTPS transfers, so every
 * caller that uses the bundled binary must take `gitChildEnv` as well.
 */

import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { getModuleDirectory } from "./module-path.ts";

/** Same name as host-core's `shell::BUNDLED_GIT_ENV`. */
export const BUNDLED_GIT_ENV = "PI_DESKTOP_BUNDLED_GIT";

/**
 * The bundled `usr/bin` directory: git plus every coreutil the agent's shell
 * tools use (`bash`, `awk`, `sed`, `grep`, `ssh`, …). A packaged build keeps it
 * in `<resources>/minigit/usr/bin`, a source checkout in
 * `apps/desktop/resources/minigit/usr/bin`.
 *
 * A directory that is gone (half-copied bundle, antivirus quarantine) is the
 * same as no bundle: callers fall back to the system tools rather than failing.
 */
export function resolveBundledBinDir(): string | null {
  const rel = join("minigit", "usr", "bin");
  const moduleDir = getModuleDirectory(import.meta.url);
  const candidates = [
    join(process.resourcesPath || "", rel),
    join(moduleDir, "../../resources", rel),
    join(moduleDir, "../../../resources", rel),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Absolute path to the bundled git, or null when this build has no bundle.
 * Callers that only need the directory should use `resolveBundledBinDir`
 * directly: the bundle can hold the shell tools even without git.exe.
 */
export function resolveBundledGit(): string | null {
  const dir = resolveBundledBinDir();
  if (!dir) return null;
  const name = process.platform === "win32" ? "git.exe" : "git";
  const git = join(dir, name);
  return existsSync(git) ? git : null;
}

/**
 * Why the bundled git is unusable, or null when it is fine.
 *
 * A build that ships no bundle at all is the documented fallback (ADR 0475) and
 * says nothing. A bundle directory that exists while the executable inside it
 * does not is different: that is a damaged package (half-copied, half-deleted),
 * and the fallback then happens by accident — PATH leads with a directory that
 * holds no git, so a system git silently wins. Nothing in the app would show
 * that, so boot reports it through `bundledGitDiagnostic` instead of leaving
 * `resolveBundledGit()`'s null to be read as "no bundle shipped".
 */
export function bundledGitDiagnostic(): string | null {
  if (resolveBundledGit()) return null;
  const dir = resolveBundledBinDir();
  if (!dir) return null;
  const name = process.platform === "win32" ? "git.exe" : "git";
  return (
    `bundled git is unavailable: ${join(dir, name)} is missing, so git falls back ` +
    "to the machine's own install (the minigit bundle is incomplete)"
  );
}

/**
 * Put the bundle at the front of this process' PATH, once.
 *
 * Every child this app spawns either inherits `process.env` directly (main
 * process tools, Autotest, MCP stdio) or builds a closed allowlist from it
 * (plugin helpers). Prepending here therefore makes *all* of them prefer the
 * app's own commands over whatever happens to be installed on the machine,
 * with the system PATH still available as the fallback. host-core's Bash tool
 * prepends the same directory on its own, so both halves of a session resolve
 * the same binaries.
 */
export function installBundledPath(): void {
  const dir = resolveBundledBinDir();
  if (!dir) return;
  const parts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  // Already first: nothing to do. Any later duplicate is removed so a repeated
  // install (several entry points loading this module) cannot grow PATH.
  if (parts[0] === dir && !parts.slice(1).includes(dir)) return;
  process.env.PATH = [dir, ...parts.filter((part) => part !== dir)].join(delimiter);
}

/** The directory holding the bundled git and its exec-path helpers. */
export function bundledGitBinDir(git: string): string | null {
  const at = Math.max(git.lastIndexOf("/"), git.lastIndexOf("\\"));
  return at > 0 ? git.slice(0, at) : null;
}

/**
 * A directory that can host a git credential helper executable.
 *
 * `dir` is the directory to put on the child PATH; `binary` the name of the
 * helper it holds (`git-credential-manager.exe` preferred, then
 * `git-credential-wincred.exe`).
 */
export type CredentialHelperLocation = { dir: string; binary: string };

/**
 * Injectable knobs for the credential-helper probe. A build that wants to run
 * without touching the machine, and a test that must not care whether Git for
 * Windows happens to be installed here, need the same thing.
 */
export type CredentialHelperProbeOptions = {
  /** Filesystem to consult. Defaults to `existsSync`. */
  exists?: (path: string) => boolean;
  /** Absolute directories to inspect before any PATH-derived guess. */
  candidateDirs?: string[];
  /** PATH to reverse-derive an install root from. Defaults to `env.PATH`. */
  path?: string;
  /** Environment holding `LOCALAPPDATA` and the Program Files roots. */
  env?: NodeJS.ProcessEnv;
  /** A `git.exe` to ignore when reverse-deriving an install from PATH. */
  excludeGit?: string | null;
};

const CREDENTIAL_HELPER_BINARIES = [
  "git-credential-manager.exe",
  "git-credential-wincred.exe",
];

/**
 * Where a Git for Windows install keeps its credential helpers.
 *
 * MinGit ships no `git-credential-*` executable at all, so a helper named by a
 * config file can only come from another install on the machine. Those sit
 * under the install root: `mingw64/bin` for the usual tree, `cmd` for the
 * per-user install. The two `C:\` entries are hard-coded because
 * `env.ProgramFiles` is missing on exactly the minimal-PATH machines this fix
 * is about, and they stay in the list when the variables are present too.
 */
function credentialHelperCandidateDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs = [
    "C:\\Program Files\\Git\\mingw64\\bin",
    "C:\\Program Files (x86)\\Git\\mingw64\\bin",
  ];
  const programFiles = env.ProgramFiles;
  const programFilesX86 = env["PROGRAMFILES(X86)"];
  if (programFiles) dirs.push(join(programFiles, "Git", "mingw64", "bin"));
  if (programFilesX86) {
    dirs.push(join(programFilesX86, "Git", "mingw64", "bin"));
  }
  if (env.LOCALAPPDATA) {
    dirs.push(
      join(env.LOCALAPPDATA, "Programs", "Git", "mingw64", "bin"),
      join(env.LOCALAPPDATA, "Programs", "Git", "cmd"),
    );
  }
  return dirs;
}

/**
 * The install root behind a `git.exe`: strip `git.exe`, then whichever of
 * `bin`/`cmd`/`mingw64` it sits in. Null for any other layout — a package
 * manager's git or a shim directory has no sibling helpers.
 */
function gitInstallRootFromGitPath(gitPath: string): string | null {
  let root = gitPath;
  // `<install>\mingw64\bin\git.exe` -> `<install>`: drop `git.exe`, `bin`,
  // and `mingw64`. A path with fewer parts than that is not an install.
  for (let depth = 0; depth < 3; depth += 1) {
    const at = Math.max(root.lastIndexOf("/"), root.lastIndexOf("\\"));
    if (at <= 0) return null;
    root = root.slice(0, at);
  }
  return isAbsolute(root) ? root : null;
}

/**
 * The credential helper a machine can provide, or null.
 *
 * The bundled MinGit tree carries no `git-credential-*` executable while its
 * own `etc/gitconfig` names `credential.helper=manager`. git resolves
 * `git-credential-<name>` on the exec-path first and PATH second, so the helper
 * can only come from a Git for Windows install elsewhere on the machine — and
 * with no such install, every git command reports that `credential-manager` is
 * not a git command.
 *
 * This finds a directory only. It says nothing about whether the helper can
 * run: Git Credential Manager spawns `sh.exe` from its own install tree, and a
 * bundled git refuses to spawn a shell outside its own tree (`Permission
 * denied`, measured 2026-12-17). `gitChildEnv` uses the answer to keep the
 * declaration honest, not to promise that authentication works.
 */
export function resolveCredentialHelper(
  options: CredentialHelperProbeOptions = {},
): CredentialHelperLocation | null {
  if (process.platform !== "win32") return null;
  const exists = options.exists ?? existsSync;
  const env = options.env ?? process.env;
  const candidates = [
    ...(options.candidateDirs ?? credentialHelperCandidateDirs(env)),
  ];

  // Reverse-derive an install root from a git.exe already on PATH, skipping the
  // bundled one: a machine that installed Git somewhere unusual still has the
  // helper.
  const exclude = options.excludeGit ?? null;
  for (const part of (options.path ?? env.PATH ?? "").split(delimiter)) {
    if (!part) continue;
    const gitPath = join(part, "git.exe");
    if (gitPath === exclude || !exists(gitPath)) continue;
    const root = gitInstallRootFromGitPath(gitPath);
    if (!root) continue;
    candidates.push(join(root, "mingw64", "bin"), join(root, "cmd"));
  }

  for (const dir of candidates) {
    for (const binary of CREDENTIAL_HELPER_BINARIES) {
      const candidate = join(dir, binary);
      if (exists(candidate)) return { dir, binary };
    }
  }
  return null;
}

/**
 * The directory holding a credential helper this machine can run, or null.
 * Callers that only need a PATH entry want this; a diagnostic that reports
 * *which* helper was found wants `resolveCredentialHelper`.
 */
export function resolveCredentialHelperBinDir(
  options: CredentialHelperProbeOptions = {},
): string | null {
  return resolveCredentialHelper(options)?.dir ?? null;
}

/**
 * Append an environment-supplied config setting without disturbing the ones
 * already there.
 *
 * `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` is how a caller
 * hands git a one-off setting, and more than one party may use it (the app, a
 * harness, a plugin). Overwriting index 0 would silently drop theirs, so the
 * entry goes to the next free index — or rewrites an existing
 * `credential.helper` entry, which is the very declaration being silenced. The
 * value is an empty string and always present: git counts every key it is
 * given and rejects a missing value.
 */
function withCredentialHelperCleared(
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const declared = Number(base.GIT_CONFIG_COUNT ?? 0);
  const count = Number.isInteger(declared) && declared > 0 ? declared : 0;
  const env: NodeJS.ProcessEnv = { ...base };
  for (let index = 0; index < count; index += 1) {
    if (env[`GIT_CONFIG_KEY_${index}`] !== "credential.helper") continue;
    env[`GIT_CONFIG_VALUE_${index}`] = "";
    return env;
  }
  env.GIT_CONFIG_COUNT = String(count + 1);
  env[`GIT_CONFIG_KEY_${count}`] = "credential.helper";
  env[`GIT_CONFIG_VALUE_${count}`] = "";
  return env;
}

/**
 * Child environment for a bundled git: its `usr/bin` leads PATH so transport
 * subcommands resolve, and the credential helper the bundle cannot provide is
 * then either found on the machine or explicitly cleared. For a system git the
 * environment is left alone — that install ships its own helpers.
 *
 * The bundle's `etc/gitconfig` declares `credential.helper=manager` while
 * MinGit ships no `git-credential-manager`. Left as is, every git command the
 * app runs prints `'credential-manager' is not a git command` first. So:
 *
 * - a helper directory was found: it joins PATH directly *behind* the bundle's
 *   `usr/bin`, so the bundled git and the coreutils beside it still win the
 *   lookup, and the declaration stands;
 * - none was found: an empty `credential.helper` is appended through
 *   `GIT_CONFIG_*`, which outranks both the bundled `etc/gitconfig` and the
 *   user's `~/.gitconfig`. No helper is then claimed and nothing complains.
 *
 * Finding the directory does not make authentication work: GCM shells out to
 * `sh.exe` from its own install tree, and git refuses to spawn a shell outside
 * the running git's own tree. That is a documented limit of the bundle
 * (ADR 0475), not something the environment can paper over.
 *
 * `credentialHelper` is injectable so a test can exercise both branches without
 * depending on what happens to be installed on the machine.
 */
export function gitChildEnv(
  git: string,
  base: NodeJS.ProcessEnv = process.env,
  credentialHelper: CredentialHelperLocation | null = resolveCredentialHelper(),
): NodeJS.ProcessEnv {
  const dir = bundledGitBinDir(git);
  if (!dir) return base;
  const separator = process.platform === "win32" ? ";" : ":";
  const head = `${dir}${separator}${base.PATH ?? ""}`;
  if (!credentialHelper) {
    return withCredentialHelperCleared({ ...base, PATH: head });
  }
  return {
    ...base,
    PATH: `${dir}${separator}${credentialHelper.dir}${separator}${base.PATH ?? ""}`,
  };
}
