import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { LOCAL_WINDOWS_OUTPUT_DIR } from "./build-desktop-release-paths.mjs";

export const DEFAULT_DEPLOY_DIR = "D:\\PiExe";
export const WINDOWS_EXECUTABLE_NAME = "PI-Workspace.exe";
/** electron-builder's `--win` output tree; the deployable application itself. */
export const UNPACKED_DIR_NAME = "win-unpacked";
/** Deployed folders are timestamped so a running instance never locks a deploy. */
export const DEPLOY_DIR_PREFIX = "PI-Workspace-";
export const DEFAULT_SOURCE_DIR = LOCAL_WINDOWS_OUTPUT_DIR;

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** `YYYYMMDD-HHmmss` in local time, the deploy folder suffix. */
export function formatDeployStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  ].join("-");
}

/** SHA256 of a file, streamed so a 200 MB+ executable is never buffered. */
async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/**
 * Deploy the whole `win-unpacked` tree to `D:\PiExe\PI-Workspace-<stamp>`.
 *
 * The portable single-file executable re-extracts ~300 MB into `%TEMP%` on
 * every launch, which costs tens of seconds with no progress UI; deploying the
 * unpacked tree instead makes start-up a plain Electron cold start. Each deploy
 * writes a fresh timestamped folder, so a running instance never holds a lock
 * on the folder being written: `<destDir>` itself is only read, never rewritten.
 * The new tree is copied to a hidden staging folder and renamed into place, so a
 * failed copy never leaves a half-written application behind. A missing source
 * or an already-taken folder name is reported and skipped, never forced.
 */
export async function deployWindowsOutput({
  sourceDir = process.env.PI_DESKTOP_BUILD_OUTPUT_DIR || DEFAULT_SOURCE_DIR,
  destDir = process.env.PI_DESKTOP_DEPLOY_DIR || DEFAULT_DEPLOY_DIR,
  stamp = formatDeployStamp(new Date()),
  log = console.log,
} = {}) {
  const unpackedDir = path.join(sourceDir, UNPACKED_DIR_NAME);
  if (!(await pathExists(path.join(unpackedDir, WINDOWS_EXECUTABLE_NAME)))) {
    log(
      `[deploy] No ${UNPACKED_DIR_NAME}/${WINDOWS_EXECUTABLE_NAME} build output found in ${sourceDir}; skipping deployment.`,
    );
    return { status: "skipped", reason: "no-output" };
  }

  const artifactName = `${DEPLOY_DIR_PREFIX}${stamp}`;
  const deployDir = path.join(destDir, artifactName);
  const stagingDir = path.join(destDir, `.${artifactName}.tmp`);

  if (await pathExists(deployDir)) {
    log(`[deploy] ${deployDir} already exists; skipping deployment to keep it intact.`);
    return { status: "skipped", reason: "exists" };
  }

  await mkdir(destDir, { recursive: true });
  await rm(stagingDir, { recursive: true, force: true });
  try {
    await cp(unpackedDir, stagingDir, { recursive: true, force: true });
    // Same-directory rename publishes the folder atomically.
    await rename(stagingDir, deployDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  const executablePath = path.join(deployDir, WINDOWS_EXECUTABLE_NAME);
  const sha256 = await sha256File(executablePath);
  log(`[deploy] Deployed ${UNPACKED_DIR_NAME} to ${deployDir}`);
  log(`[deploy] Launch ${executablePath}`);
  log(`[deploy] sha256 ${sha256}  ${WINDOWS_EXECUTABLE_NAME}`);
  return {
    status: "deployed",
    destDir,
    artifact: artifactName,
    deployDir,
    executablePath,
    sha256,
  };
}

async function main() {
  if (process.platform !== "win32") {
    console.log("[deploy] Skipping deployment: the default D:\\PiExe target is Windows-only.");
    return;
  }
  await deployWindowsOutput();
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error("[deploy] Deployment failed:", error);
    process.exitCode = 1;
  });
}
