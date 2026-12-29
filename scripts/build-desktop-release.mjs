import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  ELECTRON_DIST_CONFIG_ARG,
  assertAutotestSources,
  describeElectronDistUnavailable,
  resolveAutotestMode,
  resolveElectronDist,
  stripAutotestModeFlags,
  stripAutotestResources,
} from "./autotest-package-mode.mjs";
import {
  LOCAL_WINDOWS_OUTPUT_DIR,
  assertOutputNotInUse,
} from "./build-desktop-release-paths.mjs";
import { deployWindowsOutput } from "./deploy-desktop-output.mjs";

export { LOCAL_WINDOWS_OUTPUT_DIR, assertOutputNotInUse };

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const desktopDir = path.join(repoRoot, "apps", "desktop");

/**
 * Path of the generated config used by the `--no-autotest` lane. `out/` is
 * gitignored and the leading dot keeps the file out of the packaged `out/**`
 * glob.
 */
const NO_AUTOTEST_CONFIG_PATH = path.join(
  desktopDir,
  "out",
  ".electron-builder.no-autotest.json",
);

const rawArgs = process.argv.slice(2);
const { withAutotest } = resolveAutotestMode(rawArgs);
const forwardedArgs = stripAutotestModeFlags(rawArgs);

console.log(
  `[build-desktop-release] autotest package mode: ${
    withAutotest ? "with-autotest (default)" : "no-autotest (stripped)"
  }`,
);
const hostTarget =
  process.platform === "win32"
    ? "win"
    : process.platform === "darwin"
      ? "mac"
      : "linux";
const requestedTarget = ["linux", "mac", "win"].includes(forwardedArgs[0])
  ? forwardedArgs.shift()
  : undefined;
const target = requestedTarget ?? hostTarget;

if (!["linux", "mac", "win"].includes(target)) {
  throw new Error(`Unsupported desktop release target: ${target}`);
}

const pnpmCommand = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

function runBuilder(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(pnpmCommand, ["exec", "electron-builder", ...args], {
      // Windows exposes pnpm as a .cmd shim. Launch it through the shell so
      // Node can start the shim consistently on the hosted Windows runner.
      shell: process.platform === "win32",
      stdio: "inherit",
    });

    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `electron-builder ${target} target failed with ${
            code === null ? `signal ${signal ?? "unknown"}` : `exit code ${code}`
          }`,
        ),
      );
    });
  });
}

async function readDesktopBuildConfig() {
  const packageJsonPath = path.join(desktopDir, "package.json");
  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const buildConfig = packageJson.build;
  if (buildConfig == null || typeof buildConfig !== "object") {
    throw new Error(`No "build" configuration in ${packageJsonPath}`);
  }
  return buildConfig;
}

/**
 * electron-builder only merges the root `extraResources` with the target
 * platform's, so checking the other platforms' sources would fail a build for
 * a platform that is not being packaged.
 */
function configForTarget(buildConfig) {
  const platformConfig = buildConfig[target];
  if (platformConfig == null || typeof platformConfig !== "object") {
    return buildConfig;
  }
  return { ...buildConfig, [target]: platformConfig };
}

/**
 * `--with-autotest` is the default lane, so a missing source is a hard failure
 * instead of a silently incomplete package.
 */
async function assertWithAutotestSources() {
  const buildConfig = configForTarget(await readDesktopBuildConfig());
  const { missing, warnings } = assertAutotestSources(buildConfig, repoRoot);
  for (const warning of warnings) {
    console.warn(`[build-desktop-release] warning: ${warning}`);
  }
  if (missing.length === 0) {
    return;
  }
  console.error(
    "[build-desktop-release] with-autotest is the default packaging mode but these sources are missing:",
  );
  for (const item of missing) {
    console.error(`  - ${item}`);
  }
  console.error(
    "[build-desktop-release] build them with `pnpm --filter @pi-desktop/desktop bundle:autotest-engine` / `bundle:autotest-ui`, or pass --no-autotest to ship a package without autotest.",
  );
  process.exit(1);
}

/**
 * `--no-autotest` hands electron-builder a complete copy of the `build` config
 * with every autotest `extraResources` entry removed, at both the root and the
 * per-platform level.
 */
async function prepareNoAutotestConfig() {
  const stripped = stripAutotestResources(await readDesktopBuildConfig());
  await mkdir(path.dirname(NO_AUTOTEST_CONFIG_PATH), { recursive: true });
  await writeFile(
    NO_AUTOTEST_CONFIG_PATH,
    `${JSON.stringify(stripped, null, 2)}\n`,
    "utf8",
  );
  console.log(
    `[build-desktop-release] wrote ${path.relative(repoRoot, NO_AUTOTEST_CONFIG_PATH)} without autotest entries`,
  );
  return ["--config", NO_AUTOTEST_CONFIG_PATH];
}

/** CLI form a caller uses to point electron-builder at its own Electron dist. */
const ELECTRON_DIST_ARG_PATTERN = /^--?c(onfig)?[.=]electronDist\b/;

/**
 * Gate value for the local dist check: the Electron version the desktop app
 * declares. `devDependencies.electron` holds it today (`^43.4.1`), so the
 * comparison accepts the declared range form and not only an exact version.
 */
async function readDeclaredElectronVersion() {
  const packageJsonPath = path.join(desktopDir, "package.json");
  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const declared = packageJson.devDependencies?.electron ?? packageJson.dependencies?.electron;
  return typeof declared === "string" && declared.length > 0 ? declared : null;
}

/**
 * Without a local Electron dist, electron-builder fetches one from GitHub and
 * can wait silently for minutes on a host that cannot reach it. Reuse the
 * unpacked dist pnpm already installed — but only when it is complete and
 * matches the declared version, so a networked host keeps the upstream
 * provisioning path untouched.
 */
async function resolveElectronDistArgs() {
  if (forwardedArgs.some((arg) => ELECTRON_DIST_ARG_PATTERN.test(arg))) {
    console.log(
      "[build-desktop-release] electronDist: caller supplied one; keeping the caller value",
    );
    return [];
  }
  const expectedVersion = await readDeclaredElectronVersion();
  if (expectedVersion == null) {
    console.log(
      "[build-desktop-release] electronDist: not reusing a local dist (apps/desktop/package.json declares no electron dependency); electron-builder will provision Electron itself",
    );
    return [];
  }
  const dist = resolveElectronDist({ repoRoot, expectedVersion });
  if (dist == null) {
    console.log(
      `[build-desktop-release] electronDist: not reusing a local dist (${describeElectronDistUnavailable(
        { repoRoot, expectedVersion },
      )}); electron-builder will provision Electron itself`,
    );
    return [];
  }
  console.log(
    `[build-desktop-release] electronDist: reusing local unpacked dist ${dist.version} at ${dist.path}`,
  );
  return [`${ELECTRON_DIST_CONFIG_ARG}=${dist.path}`];
}

let builderConfigArgs = [];
if (withAutotest) {
  await assertWithAutotestSources();
} else {
  builderConfigArgs = await prepareNoAutotestConfig();
}
const electronDistArgs = await resolveElectronDistArgs();

if (target === "win") {
  await assertOutputNotInUse({ outputDir: LOCAL_WINDOWS_OUTPUT_DIR });
  // Only the directory this build is about to write is cleaned; the shared
  // `release/` tree a running portable client may live in is never touched.
  await rm(LOCAL_WINDOWS_OUTPUT_DIR, { recursive: true, force: true });
  await runBuilder([
    "--win",
    "portable",
    "--publish",
    "never",
    ...forwardedArgs,
    ...builderConfigArgs,
    "-c.extraMetadata.piDistribution=portable",
    `-c.directories.output=${LOCAL_WINDOWS_OUTPUT_DIR}`,
    ...electronDistArgs,
  ]);
  if (process.platform === "win32") {
    await deployWindowsOutput({ sourceDir: LOCAL_WINDOWS_OUTPUT_DIR });
  }
} else {
  await runBuilder([
    `--${target}`,
    "--publish",
    "never",
    ...forwardedArgs,
    ...builderConfigArgs,
    ...electronDistArgs,
  ]);
}
