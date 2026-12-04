#!/usr/bin/env node
/**
 * One command that turns this checkout into a branded, verified Windows build.
 *
 * Why this exists: the canonical `pack` chain downloads Electron and winCodeSign,
 * so on an intranet machine it fails halfway. Working around that by hand ends in
 * `-c.win.signAndEditExecutable=false`, which silently also skips the icon and the
 * version resource: every subsequent build carries Electron's icon and Electron's
 * ProductName, and nothing in the pipeline notices. Two ways out are both closed
 * here - the arguments are fixed in one place, and the result is verified before
 * the command reports success.
 *
 * Usage:
 *   node scripts/package-windows.mjs                # full build into apps/desktop/release
 *   node scripts/package-windows.mjs --verify-only  # check the tree that is there now
 *   node scripts/package-windows.mjs --skip-deps    # keep the package dist/ that exist
 *   node scripts/package-windows.mjs --with-python  # also re-sync resources/python
 *   node scripts/package-windows.mjs --allow-running # build while the app is open (unsafe)
 *   node scripts/package-windows.mjs --skip-verify  # iterate: skip the tree verifier
 *   node scripts/package-windows.mjs --skip-autotest-ui # keep the AutoTest workbench dist as it is
 *   node scripts/package-windows.mjs --rebuild-rust # force the release Rust compile
 *
 * Deliberate defaults:
 * - Electron is taken from `node_modules/electron/dist` when it is there, so no
 *   download is attempted on a machine that already has the matching version.
 * - Signing stays off unless a certificate is configured, but resource editing
 *   (icon + version strings) always stays ON: `signExecutable`, never
 *   `signAndEditExecutable`.
 * - `resources/python` is left alone: re-syncing it replaces the signed CPython
 *   binaries with the unsigned bundled ones unless the wheel cache is complete.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLlamaRuntime } from "./check-llama-runtime.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APP = join(REPO, "apps", "desktop");

/**
 * Where electron-builder writes the unpacked tree and the installer.
 *
 * Normally `release`. The override exists because a previous run's `app.asar` can
 * remain open in a handle long after every build process is gone — an on-access
 * scanner, typically — and Windows then refuses to replace it. The rename test
 * fails, `electron-builder` fails on EBUSY, and nothing visible owns the file.
 * Writing to a fresh directory sidesteps that without deleting or killing
 * anything, and the verification below follows the same variable.
 */
const rawArgs = process.argv.slice(2);
const outFlag = rawArgs.indexOf("--out");
const outputDir = outFlag >= 0 && rawArgs[outFlag + 1] ? rawArgs[outFlag + 1] : "release";
const RELEASE = join(APP, outputDir);
const UNPACKED = join(RELEASE, "win-unpacked");
const VERIFY = join(REPO, "scripts", "verify-windows-package.ps1");

const argv = new Set(process.argv.slice(2));
const verifyOnly = argv.has("--verify-only");
const skipDeps = argv.has("--skip-deps");

// pnpm 12 installs before running a script whenever `node_modules` and the lockfile
// disagree. In a shared checkout that turns `pnpm … bundle` — five seconds of bundling
// — into a full install with a native rebuild: measured at 29m53s in one run. The flag
// means "the dependency tree is as good as it gets", so it covers this implicit
// install too; a truly missing dependency fails loudly at the build step instead.
if (skipDeps) process.env.npm_config_verify_deps_before_run = "false";
const skipVerify = argv.has("--skip-verify");
const rebuildRust = argv.has("--rebuild-rust");
const withPython = argv.has("--with-python");
const allowRunning = argv.has("--allow-running");
const skipAutotestUi = argv.has("--skip-autotest-ui");

/**
 * When this run started.
 *
 * A piped invocation can end with exit code 0 while a build step quietly bailed
 * (`pnpm` refuses a redirected stdout with "… is not a tty"), and a stale
 * `win-unpacked` from a previous run then gets verified and reported as PASS. The
 * tree's own mtime is the only proof that *this* run produced it.
 */
const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);

function assertPackageIsFresh() {
  const exe = join(UNPACKED, "Pi-Workspace.exe");
  if (!existsSync(exe)) {
    process.stderr.write(`\nno package at ${exe}\n`);
    process.exit(4);
  }
  const { mtimeMs } = statSync(exe);
  if (mtimeMs < STARTED_AT) {
    process.stderr.write(
      `\nRESULT: FAIL — ${exe} was not rebuilt by this run ` +
        `(mtime ${new Date(mtimeMs).toISOString()}, run started ${new Date(STARTED_AT).toISOString()})\n` +
        "A build step failed or bailed out early; the tree on disk is from an earlier build.\n" +
        "Run it again from a terminal, without piping stdout.\n",
    );
    process.exit(5);
  }
}

/**
 * Per-step wall clock.
 *
 * The build is long enough that "which step is the slow one" is worth printing
 * instead of guessing, and the answer moves with what changed: a JS-only change
 * spends its time in electron-builder, a Rust change in the linker.
 */
const timings = [];
let openStep = null;

// A silent `exit 2` mid-build costs more to diagnose than the build costs to run:
// the log ends on whatever the last child printed and says nothing about who quit.
// Name the step that was open and the code, so the next failure is one line to read.
process.on("exit", (code) => {
  if (!code) return;
  const where = openStep ? ` during "${openStep.title}"` : " before the first step";
  process.stderr.write(`\npackage-windows: exit code ${code}${where}\n`);
});

function step(title) {
  closeStep();
  openStep = { title, startedAt: Date.now() };
  process.stdout.write(`\n=== ${title} ===\n`);
}

function closeStep() {
  if (!openStep) return;
  timings.push({ title: openStep.title, ms: Date.now() - openStep.startedAt });
  openStep = null;
}

function printTimings() {
  closeStep();
  if (timings.length === 0) return;
  const width = Math.max(...timings.map((entry) => entry.title.length));
  const total = timings.reduce((sum, entry) => sum + entry.ms, 0);
  process.stdout.write("\n=== step timings ===\n");
  for (const entry of timings) {
    process.stdout.write(`  ${entry.title.padEnd(width)}  ${(entry.ms / 1000).toFixed(1)}s\n`);
  }
  process.stdout.write(`  ${"total".padEnd(width)}  ${(total / 1000).toFixed(1)}s\n`);
}

process.on("exit", printTimings);

function autotestUiIsStale() {
  const uiRoot = join(REPO, "services", "autotest", "ui");
  const built = join(uiRoot, "dist", "index.html");
  if (!existsSync(built)) return true;
  const builtAt = statSync(built).mtimeMs;
  const roots = [join(uiRoot, "src"), join(REPO, "services", "autotest", "ui-shell")];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        // Build config counts too: a new dependency or a tailwind change alters
        // the bundle without touching anything under src/.
        if (!/\.(ts|vue|css|json|html)$/.test(entry.name)) continue;
        if (statSync(full).mtimeMs > builtAt) return true;
      }
    }
    for (const name of ["package.json", "vite.config.ts", "tsconfig.json"]) {
      const file = join(uiRoot, name);
      if (existsSync(file) && statSync(file).mtimeMs > builtAt) return true;
    }
  }
  return false;
}

/**
 * A cheap fingerprint of the files a step reads.
 *
 * Path, mtime and size, not contents: a build tool only needs to know whether
 * anything moved, and hashing every crate on every run costs more than it saves.
 * A `git checkout` rewrites mtimes, which errs toward rebuilding.
 */
function inputsFingerprint(roots, extraFiles) {
  const rows = [];
  const walk = (root) => {
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name === "target" || entry.name === "dist" || entry.name === "out") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!/\.(rs|toml)$/.test(entry.name)) continue;
        const stat = statSync(full);
        rows.push(`${full}:${Math.round(stat.mtimeMs)}:${stat.size}`);
      }
    }
  };
  for (const root of roots) walk(root);
  for (const file of extraFiles) {
    if (!existsSync(file)) continue;
    const stat = statSync(file);
    rows.push(`${file}:${Math.round(stat.mtimeMs)}:${stat.size}`);
  }
  rows.sort();
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}

/** Read a stamp written by a previous successful run. */
function readStamp(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Record what a step consumed, so the next run can tell whether to repeat it. */
function writeStamp(file, payload) {
  try {
    writeFileSync(file, JSON.stringify(payload));
  } catch {
    // A stamp that cannot be written costs one rebuild, never a wrong artifact.
  }
}

const RUST_INPUT_ROOTS = [join(REPO, "crates")];
const RUST_INPUT_FILES = [join(REPO, "Cargo.toml"), join(REPO, "Cargo.lock")];

/**
 * Whether a release binary already covers every Rust input.
 *
 * The binary's own mtime has to match the stamp as well: a binary someone else
 * rebuilt is not the one this stamp describes.
 */
function rustBinaryIsFresh(binary, stampFile, fingerprint) {
  if (!existsSync(binary)) return false;
  const stamp = readStamp(stampFile);
  if (!stamp || stamp.fingerprint !== fingerprint) return false;
  return Math.round(statSync(binary).mtimeMs) === stamp.binaryMtimeMs;
}

/** Whether `apps/desktop/out` already covers the current renderer and main sources. */
function electronViteIsFresh() {
  const built = join(APP, "out", "main", "index.js");
  if (!existsSync(built)) return false;
  const fingerprint = inputsFingerprint(
    [join(APP, "src"), join(APP, "electron")],
    [
      join(APP, "package.json"),
      join(APP, "electron.vite.config.ts"),
      join(APP, "tsconfig.json"),
    ],
  );
  const stamp = readStamp(join(APP, "out", ".package-stamp.json"));
  return Boolean(stamp) && stamp.fingerprint === fingerprint;
}

/** Whether a release binary already covers every Rust input. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    // pnpm refuses to run with a pipe where a terminal is expected ("stdin is
    // not a tty") when a parent process hands it an inherited non-tty stdin.
    stdio: ["ignore", "inherit", "inherit"],
    cwd: options.cwd ?? REPO,
    env: { ...process.env, ...(options.env ?? {}) },
    // On Windows `pnpm` only exists as pnpm.cmd, and Node does not apply PATHEXT
    // without a shell: spawn would fail with ENOENT before the first step runs.
    shell: process.platform === "win32" || Boolean(options.shell),
  });
  if (result.error) {
    process.stderr.write(`cannot run ${command}: ${result.error.message}
`);
    throw result.error;
  }
  return result.status ?? 1;
}

/**
 * How many running Pi-Workspace.exe processes have *this* tree open.
 *
 * Counting them by image name refused packaging whenever the installed copy in
 * `D:/Apps/Pi-next` was open, which is most of the day and shares nothing with
 * `release/win-unpacked`. Only a process whose image lives under the tree can hold it
 * open, so read each one's path. A process whose path cannot be read counts as a
 * conflict: destroying a tree out from under a running app is worse than one refused
 * build, and the empty path is indistinguishable from "open from here".
 */
function runningAppCount() {
  if (process.platform !== "win32") return 0;
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Get-Process Pi-Workspace -ErrorAction SilentlyContinue | " +
        "ForEach-Object { if ($_.Path) { $_.Path } else { '<unknown>' } }",
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0 || !result.stdout) return 0;
  const tree = UNPACKED.toLowerCase().replace(/\\/g, "/");
  let count = 0;
  for (const line of result.stdout.split(/\r?\n/)) {
    const path = line.trim().toLowerCase().replace(/\\/g, "/");
    if (!path) continue;
    if (path === "<unknown>" || path.startsWith(tree + "/")) count += 1;
  }
  return count;
}

function localElectronDist() {
  const dist = join(APP, "node_modules", "electron", "dist");
  return existsSync(join(dist, "electron.exe")) ? dist : "";
}

function signingConfigured() {
  const env = process.env;
  return Boolean(
    env.CSC_LINK || env.CSC_NAME || env.WINDOWS_SIGN_CERT ||
    env.AZURE_TENANT_ID || env.AZURE_KEY_VAULT_URI,
  );
}

function verify() {
  step("verify packaged tree");
  if (process.platform === "win32") {
    return run("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", VERIFY, "-Root", UNPACKED,
    ]);
  }
  process.stdout.write("verification is Windows-only; skipped\n");
  return 0;
}

if (verifyOnly) {
  process.exit(verify());
}

// ADR 0417 ships the local inference runtime as prebuilt DLLs; a partial or
// missing staging produces a bundle whose router cannot load llama.cpp.
assertLlamaRuntime();

// 1. Refuse to destroy a tree that is in use.
const running = runningAppCount();
if (running > 0 && !allowRunning) {
  process.stdout.write(
    `Pi-Workspace.exe is running (${running} processes) and holds ${UNPACKED} open.\n` +
    "Close it, then run this again. Deleting the tree underneath a running app is\n" +
    "how the previous build left a directory with one file in it.\n",
  );
  process.exit(2);
}

// 2. Package dist/ of the workspace packages. A packaging run that reuses a stale
//    dist ships yesterday's strings: the renderer bundles from source, the main
//    process bundles from the package's built output.
if (!skipDeps) {
  step("build workspace package dists");
  // `pnpm -r --if-present build` is the repository's own `build:js`, and it avoids
  // the `^` selector: through cmd.exe that character is an escape, so the filter
  // form would have to be quoted differently for every shell.
  // `@pi-workspace/desktop...` is the app and its dependency closure. A bare
  // `-r build` also builds `docs` (vitepress), which is not shipped here and
  // aborts with "stdin is not a tty" when the log is redirected.
  const deps = run("pnpm", ["--filter", "@pi-workspace/desktop...", "build"]);
  if (deps !== 0) process.exit(deps);
  writeStamp(join(APP, "out", ".package-stamp.json"), {
    fingerprint: inputsFingerprint(
      [join(APP, "src"), join(APP, "electron")],
      [
        join(APP, "package.json"),
        join(APP, "electron.vite.config.ts"),
        join(APP, "tsconfig.json"),
      ],
    ),
  });
}

if (withPython) {
  step("re-sync resources/python");
  const python = run("pnpm", ["--filter", "@pi-workspace/desktop", "run", "bundle:python"], { shell: true });
  if (python !== 0) process.exit(python);
}

step("bundle agent runtime");
const runtime = run("pnpm", ["-C", "packages/agent-runtime", "bundle"], { shell: true });
if (runtime !== 0) process.exit(runtime);

/*
 * The AutoTest workbench is a second front end: a Vue app under
 * `services/autotest/ui` whose built `dist` is what `extraResources` copies into
 * `resources/autotest/ui/dist`. Nothing else in this pipeline rebuilds it, and
 * `dist` is not tracked, so before this step a packaged client could serve a
 * workbench that was days older than its own source — the surface rendering an
 * interface the repository had already moved past.
 *
 * The build is 40 seconds when the source moved and skipped otherwise.
 */
if (!skipAutotestUi) {
  step("bundle autotest workbench UI");
  if (autotestUiIsStale()) {
    // `npm`, not `pnpm`: that package is built by its own npm workspace
    // (`npm --prefix ... run build`), which is how the app's `pack` script does it.
    const ui = run("npm", ["--prefix", "services/autotest/ui", "run", "build"], {
      shell: true,
    });
    if (ui !== 0) process.exit(ui);
  } else {
    process.stdout.write("dist is newer than every source file — keeping it\n");
  }
}

// Re-linking host-core for a JS-only change is minutes of a build that otherwise
// takes seconds, so the binary is reused while it is newer than every Rust input.
// `--rebuild-rust` forces a compile and `--verify-only` never reaches this point.
//
// A thin-LTO profile (`release-pack`, `lto = "thin"`, `codegen-units = 16`) was
// written to cut the 7-9 minute fat-LTO link and dropped again: any profile whose
// artifacts are not already cached compiles the C dependencies from source, and
// that fails here with `c1xx: fatal error C1083: cannot open compiler intermediate
// file ...\_CL_*: Permission denied` — cl.exe cannot write its middle file where
// this agent's terminal allows it, and redirecting TMP/TEMP does not help. Run the
// profile from a normal shell before offering it again.
const hostExe = join(REPO, "target", "release", "pi-desktop-host-core.exe");
// Cargo decides freshness, for the reason spelled out at the kernel step: the
// mtime rule counts every crate in the tree, so touching autotest-core used to
// force a ten-minute host-core rebuild for nothing. A build with nothing to do
// costs about a second.
step("build host-core (release)");
const hostFingerprint = inputsFingerprint(RUST_INPUT_ROOTS, RUST_INPUT_FILES);
const hostStamp = join(REPO, "target", "release", ".package-stamp-host-core.json");
if (!rebuildRust && rustBinaryIsFresh(hostExe, hostStamp, hostFingerprint)) {
  process.stdout.write("host-core is newer than every Rust input — keeping it\n");
} else {
  const host = run("cargo", ["build", "--release", "-p", "host-core", "--locked"]);
  if (host !== 0) process.exit(host);
  writeStamp(hostStamp, {
    fingerprint: hostFingerprint,
    binaryMtimeMs: Math.round(statSync(hostExe).mtimeMs),
  });
}

// The AutoTest platform service is its own binary next to host-core: same
// release profile, same reuse rule, so a JS-only change does not pay for it.
const autotestExe = join(REPO, "target", "release", "pi-autotest.exe");
step("build autotest-core (release)");
const engineStamp = join(REPO, "target", "release", ".package-stamp-autotest-core.json");
if (!rebuildRust && rustBinaryIsFresh(autotestExe, engineStamp, hostFingerprint)) {
  process.stdout.write("autotest-core is newer than every Rust input — keeping it\n");
} else {
  const engine = run("cargo", ["build", "--release", "-p", "autotest-core", "--locked"]);
  if (engine !== 0) process.exit(engine);
  writeStamp(engineStamp, {
    fingerprint: hostFingerprint,
    binaryMtimeMs: Math.round(statSync(autotestExe).mtimeMs),
  });
}

// The kernel ships from `target/release` too. This script used to only check that
// it existed, which is the one half-install the tree cannot show: the UI and
// host-core are fresh, the agent loop inside is days old, and every behaviour that
// lives in the kernel silently is not the one that was just built. The same
// fingerprint rule host-core uses applies here, and `--rebuild-rust` compiles it
// rather than telling the caller to run a second command.
const agentExe = join(REPO, "target", "release", "nubo-proto.exe");
const agentStamp = join(REPO, "target", "release", ".package-stamp-kernel.json");
if (!rebuildRust && rustBinaryIsFresh(agentExe, agentStamp, hostFingerprint)) {
  step("build agent kernel (release)");
  process.stdout.write("kernel is newer than every Rust input — keeping it\n");
} else if (rebuildRust) {
  step("build agent kernel (release)");
  const kernel = run("cargo", [
    "build", "--release", "-p", "agent-core", "--bin", "nubo-proto", "--locked",
  ]);
  if (kernel !== 0) process.exit(kernel);
  writeStamp(agentStamp, {
    fingerprint: hostFingerprint,
    binaryMtimeMs: Math.round(statSync(agentExe).mtimeMs),
  });
} else if (!existsSync(agentExe)) {
  process.stderr.write(
    `missing ${agentExe}\nRun \`pnpm --filter @pi-workspace/desktop run build:agent-release\` first.\n`,
  );
  process.exit(3);
} else {
  // Let cargo decide. The mtime rule above walks every crate in the tree, so the
  // kernel counted as stale whenever a crate it does not depend on — host-core,
  // autotest-core — was touched. In a shared checkout that happens continuously,
  // and every package ended up blocked behind someone else's typing. Building is
  // a no-op when the dependency closure is unchanged, and it is the only judge
  // that knows that closure.
  const kernel = run("cargo", [
    "build", "--release", "-p", "agent-core", "--bin", "nubo-proto", "--locked",
  ]);
  if (kernel !== 0) process.exit(kernel);
  writeStamp(agentStamp, {
    fingerprint: hostFingerprint,
    binaryMtimeMs: Math.round(statSync(agentExe).mtimeMs),
  });
}

// The dependency-closure build above already ran the app's own `build`
// (electron-vite), so running it again here bought a second identical bundle for
// a minute and a half. Only the `--skip-deps` path still needs it.
if (skipDeps) {
  step("electron-vite build");
  // 2.7 minutes for a bundle nobody changed: the packaged `out/` from the last run
  // already covers these sources. The stamp records what it was built from, so a
  // touched file — by this session or another one in the shared checkout — rebuilds.
  if (electronViteIsFresh()) {
    process.stdout.write("out/ is newer than every renderer and main source — keeping it\n");
  } else {
    const vite = run("pnpm", ["exec", "electron-vite", "build"], { cwd: APP, shell: true });
    if (vite !== 0) process.exit(vite);
    writeStamp(join(APP, "out", ".package-stamp.json"), {
      fingerprint: inputsFingerprint(
        [join(APP, "src"), join(APP, "electron")],
        [
          join(APP, "package.json"),
          join(APP, "electron.vite.config.ts"),
          join(APP, "tsconfig.json"),
        ],
      ),
    });
  }
}

step("electron-builder");
const builderArgs = [
  "exec", "electron-builder", "--dir", "--win", "--publish", "never",
  `-c.directories.output=${RELEASE}`,
];
const dist = localElectronDist();
if (dist) builderArgs.push(`-c.electronDist=${dist}`);
if (!signingConfigured()) {
  // Editing the executable's resources (icon, version) is what makes the build
  // look like Pi-Workspace instead of Electron; only signing is skipped.
  builderArgs.push("-c.win.signExecutable=false");
}
const pack = run("pnpm", builderArgs, { cwd: APP, shell: true });
if (pack !== 0) process.exit(pack);

// 3. Never report success for a tree that ships the wrong icon or stale content.
//    `--skip-verify` exists for the iterate-then-verify-once loop; a tree that is
//    about to be installed still goes through the verifier.
if (skipVerify) {
  step("verify packaged tree: skipped (--skip-verify)");
  assertPackageIsFresh();
  process.exit(0);
}
assertPackageIsFresh();
process.exit(verify());
