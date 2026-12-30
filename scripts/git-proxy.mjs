#!/usr/bin/env node
/**
 * Push and pull PI-Desktop through the gh-proxy mirror with a GitHub token.
 *
 * Usage:
 *   node scripts/git-proxy.mjs push [branch]
 *   node scripts/git-proxy.mjs pull [branch]
 *   pnpm git:push
 *   pnpm git:pull
 *
 * The GitHub token is read from GH_TOKEN and handed to git as an
 * Authorization header config entry, so it never appears in remote URLs,
 * `.git/config`, command-line arguments, or logs. Both push and pull target
 * the fork remote through https://gh-proxy.com/ per gh-proxy's private-repo
 * guide (HTTP header token method).
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const PROXY_URL = "https://gh-proxy.com/https://github.com/xiognws/PI-Desktop.git";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function runGit(args, env) {
  const result = spawnSync("git", args, { cwd: root, stdio: "inherit", env });
  if (result.error) {
    fail(`Failed to run git: ${result.error.message}`);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

/**
 * Run a repository script with the current node, so the tripwire uses the same
 * runtime as the caller and needs no shell.
 */
function runNode(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error) {
    fail(`Failed to run node ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`\`node ${args.join(" ")}\` failed; fix the reported problems before pushing.`);
  }
}

function readCurrentBranch() {
  const result = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const name = result.stdout?.trim();
  if (result.status !== 0 || !name || name === "HEAD") {
    return null;
  }
  return name;
}

function buildGitEnv(token) {
  const parsed = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "0", 10);
  const baseCount = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(baseCount + 1),
    [`GIT_CONFIG_KEY_${baseCount}`]: "http.extraheader",
    [`GIT_CONFIG_VALUE_${baseCount}`]: `Authorization: Bearer ${token}`,
  };
}

const [action, branchArg] = process.argv.slice(2);
if (action !== "push" && action !== "pull") {
  fail("Usage: node scripts/git-proxy.mjs <push|pull> [branch]");
}

const currentBranch = readCurrentBranch();
if (!currentBranch) {
  fail("Cannot push or pull from a detached HEAD; check out a branch first.");
}

const branch = branchArg ?? currentBranch;
if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || branch.startsWith("/")) {
  fail(`Invalid branch name: ${branch}`);
}

const token = process.env.GH_TOKEN?.trim();
if (!token) {
  fail("GH_TOKEN is not set. Export a GitHub token with Contents read/write access.");
}

const env = buildGitEnv(token);

if (action === "push") {
  // Publishing main is the only step that can put unbuildable code in front of
  // every other checkout, so the structural tripwire runs here. It is a
  // one-second check on top of the authoritative `pnpm typecheck`, aimed at the
  // merge damage that git auto-merges without a conflict: a module that was
  // never committed, and one member added twice in one type.
  if (branch === "main") {
    runNode(["scripts/check-merge-integrity.mjs"]);
  }
  runGit(["push", PROXY_URL, `${branch}:refs/heads/${branch}`], env);
  process.exit(0);
}

if (currentBranch !== branch) {
  fail(
    `Current branch is "${currentBranch}" but pull targets "${branch}". ` +
      `Switch to "${branch}" first (e.g. git switch ${branch}).`,
  );
}

runGit(["fetch", PROXY_URL, `${branch}:refs/remotes/origin/${branch}`], env);
runGit(["merge", "--ff-only", `refs/remotes/origin/${branch}`], env);
