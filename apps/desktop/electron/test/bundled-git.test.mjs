/**
 * Regression tests for ADR 0475 ("bundled git first") on the main-process
 * clone path and the bundled-git lookups.
 *
 * Only the decidable parts are tested: exe resolution, exec-path prepending,
 * and the system-git fallback when no bundle ships. A real clone is an
 * integration path; no git is spawned here.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

const {
  BUNDLED_GIT_ENV,
  bundledGitBinDir,
  bundledGitDiagnostic,
  gitChildEnv,
  installBundledPath,
  resolveBundledBinDir,
  resolveBundledGit,
} = await import("../main/bundled-git.ts");
const { gitCloneLaunch } = await import("../main/git-clone.ts");

const delimiter = process.platform === "win32" ? ";" : ":";
const exeName = process.platform === "win32" ? "git.exe" : "git";

/** Build a resources tree that looks like a MinGit bundle. */
async function fakeBundle() {
  const root = await mkdtemp(join(tmpdir(), "bundled-git-"));
  const binDir = join(root, "minigit", "usr", "bin");
  await mkdir(binDir, { recursive: true });
  const git = join(binDir, exeName);
  await writeFile(git, "");
  return { root, binDir, git };
}

test("BUNDLED_GIT_ENV matches the host-core variable name", () => {
  assert.equal(BUNDLED_GIT_ENV, "PI_DESKTOP_BUNDLED_GIT");
});

test("resolveBundledGit finds the bundled git under this build's resources", async () => {
  const { root, git } = await fakeBundle();
  const previous = process.resourcesPath;
  try {
    process.resourcesPath = root;
    assert.equal(resolveBundledGit(), git);
  } finally {
    process.resourcesPath = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveBundledGit only returns a real file", () => {
  const git = resolveBundledGit();
  if (git !== null) assert.ok(existsSync(git), `bundled git must exist: ${git}`);
});

test("bundledGitBinDir takes the exe's directory and rejects a bare command", () => {
  assert.equal(bundledGitBinDir("C:\\app\\usr\\bin\\git.exe"), "C:\\app\\usr\\bin");
  assert.equal(bundledGitBinDir("/app/usr/bin/git"), "/app/usr/bin");
  assert.equal(bundledGitBinDir("git"), null);
});

test("gitChildEnv puts the bundled git's directory at the front of PATH", () => {
  const env = gitChildEnv(
    process.platform === "win32" ? "C:\\app\\usr\\bin\\git.exe" : "/app/usr/bin/git",
    { PATH: "/bin:/usr/bin" },
    null,
  );
  assert.ok(env.PATH.startsWith(process.platform === "win32" ? "C:\\app\\usr\\bin" : "/app/usr/bin"));
  assert.ok(env.PATH.endsWith(`${delimiter}/bin:/usr/bin`));
});

test("gitChildEnv returns a bare command's environment unchanged", () => {
  const base = { PATH: "/bin" };
  assert.equal(gitChildEnv("git", base), base);
});

test("gitCloneLaunch uses the bundled git and prepends its exec-path to the child PATH", () => {
  const base = { PATH: "/bin" };
  const git = process.platform === "win32" ? "C:\\app\\usr\\bin\\git.exe" : "/app/usr/bin/git";
  const launch = gitCloneLaunch("/repo", () => git, base);
  assert.equal(launch.program, git);
  assert.equal(launch.options.cwd, "/repo");
  assert.equal(launch.options.windowsHide, true);
  const dir = process.platform === "win32" ? "C:\\app\\usr\\bin" : "/app/usr/bin";
  assert.equal(launch.options.env.PATH, `${dir}${delimiter}/bin`);
});

test("without a bundle gitCloneLaunch falls back to system git and leaves the env alone", () => {
  const base = { PATH: "/bin" };
  const launch = gitCloneLaunch("/repo", () => null, base);
  assert.equal(launch.program, "git");
  assert.equal(launch.options.env, base);
  assert.equal(launch.options.cwd, "/repo");
});

test("installBundledPath leads PATH with the bundle and drops later duplicates", async () => {
  const { root, binDir } = await fakeBundle();
  const previousResources = process.resourcesPath;
  const previousPath = process.env.PATH;
  try {
    process.resourcesPath = root;
    process.env.PATH = ["/first", binDir, "/last"].join(delimiter);
    installBundledPath();
    assert.equal(process.env.PATH, [binDir, "/first", "/last"].join(delimiter));
  } finally {
    process.resourcesPath = previousResources;
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("installBundledPath is idempotent", async () => {
  const { root, binDir } = await fakeBundle();
  const previousResources = process.resourcesPath;
  const previousPath = process.env.PATH;
  try {
    process.resourcesPath = root;
    process.env.PATH = binDir;
    installBundledPath();
    const once = process.env.PATH;
    installBundledPath();
    assert.equal(process.env.PATH, once);
    assert.equal(process.env.PATH, binDir);
  } finally {
    process.resourcesPath = previousResources;
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveBundledBinDir points at a real directory", () => {
  const dir = resolveBundledBinDir();
  if (dir !== null) assert.ok(existsSync(dir), `bundled bin dir must exist: ${dir}`);
});

test("bundledGitDiagnostic reports a directory that exists without its git", async () => {
  const root = await mkdtemp(join(tmpdir(), "bundled-git-broken-"));
  const binDir = join(root, "minigit", "usr", "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, process.platform === "win32" ? "bash.exe" : "bash"), "");
  const previous = process.resourcesPath;
  try {
    process.resourcesPath = root;
    assert.equal(resolveBundledGit(), null);
    const message = bundledGitDiagnostic();
    assert.ok(message, "a bundle without its git must produce a diagnostic");
    assert.ok(message.includes(exeName), `diagnostic should name ${exeName}: ${message}`);
    assert.ok(message.includes(binDir), `diagnostic should name the bundle directory: ${message}`);
  } finally {
    process.resourcesPath = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("bundledGitDiagnostic stays silent on a complete bundle", async () => {
  const { root } = await fakeBundle();
  const previous = process.resourcesPath;
  try {
    process.resourcesPath = root;
    assert.equal(bundledGitDiagnostic(), null);
  } finally {
    process.resourcesPath = previous;
    await rm(root, { recursive: true, force: true });
  }
});
