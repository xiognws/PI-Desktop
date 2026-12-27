import { constants, copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  LOCAL_WINDOWS_OUTPUT_DIR,
  checkPathWritable,
} from "./build-desktop-release-paths.mjs";

export const DEFAULT_DEPLOY_DIR = "D:\\PiExe";
export const WINDOWS_EXECUTABLE_NAME = "PI-Workspace.exe";
export const DEFAULT_SOURCE_DIR = LOCAL_WINDOWS_OUTPUT_DIR;

/** Windows error codes that mean "another process holds this file open". */
const OCCUPIED_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function isOccupied(error) {
  return OCCUPIED_CODES.has(error?.code);
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function removeIfPresent(target) {
  await rm(target, { force: true }).catch(() => undefined);
}

function logOccupied(target, log) {
  log(`[deploy] ${target} is occupied; skipping deployment.`);
}

/**
 * Deploy the single PI-Workspace.exe Windows package to D:\PiExe by default.
 *
 * Only `<destDir>/PI-Workspace.exe` is written. Every other file in the
 * destination belongs to the user and is left untouched: the new binary is
 * copied to a temporary sibling and moved into place with a same-directory
 * rename, so the existing executable either is fully replaced or stays intact.
 * A locked target is reported and skipped, never forced.
 */
export async function deployWindowsOutput({
  sourceDir = process.env.PI_DESKTOP_BUILD_OUTPUT_DIR || DEFAULT_SOURCE_DIR,
  destDir = process.env.PI_DESKTOP_DEPLOY_DIR || DEFAULT_DEPLOY_DIR,
  log = console.log,
} = {}) {
  const artifactPath = path.join(sourceDir, WINDOWS_EXECUTABLE_NAME);
  if (!(await pathExists(artifactPath))) {
    log(
      `[deploy] No ${WINDOWS_EXECUTABLE_NAME} build output found in ${sourceDir}; skipping deployment.`,
    );
    return { status: "skipped", reason: "no-output" };
  }

  const destPath = path.join(destDir, WINDOWS_EXECUTABLE_NAME);
  const stagingPath = path.join(destDir, `.${WINDOWS_EXECUTABLE_NAME}.tmp`);

  if (await pathExists(destDir)) {
    const info = await stat(destDir);
    if (!info.isDirectory()) {
      logOccupied(destDir, log);
      return { status: "skipped", reason: "occupied" };
    }
  } else {
    await mkdir(destDir, { recursive: true });
  }

  if (await pathExists(destPath)) {
    const { writable, code } = await checkPathWritable(destPath);
    if (!writable) {
      log(
        `[deploy] ${destPath} is in use (${code}): Close all running PI Workspace instances and retry.`,
      );
      logOccupied(destPath, log);
      return { status: "skipped", reason: "occupied" };
    }
  }

  try {
    await copyFile(artifactPath, stagingPath, constants.COPYFILE_FICLONE);
  } catch (error) {
    await removeIfPresent(stagingPath);
    if (isOccupied(error)) {
      logOccupied(destPath, log);
      return { status: "skipped", reason: "occupied" };
    }
    throw error;
  }

  try {
    // Same-directory rename replaces the target atomically; when the target is
    // locked by a running instance the rename fails and the old file survives.
    await rename(stagingPath, destPath);
  } catch (error) {
    if (isOccupied(error)) {
      await removeIfPresent(stagingPath);
      logOccupied(destPath, log);
      return { status: "skipped", reason: "occupied" };
    }
    // Filesystems that reject rename-over-existing: copy in place instead. A
    // failed copy still leaves the previous executable valid.
    try {
      await copyFile(artifactPath, destPath);
    } catch (copyError) {
      await removeIfPresent(stagingPath);
      if (isOccupied(copyError)) {
        logOccupied(destPath, log);
        return { status: "skipped", reason: "occupied" };
      }
      throw copyError;
    }
  } finally {
    await removeIfPresent(stagingPath);
  }

  log(`[deploy] Deployed ${WINDOWS_EXECUTABLE_NAME} to ${destDir}`);
  return {
    status: "deployed",
    destDir,
    artifact: WINDOWS_EXECUTABLE_NAME,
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
