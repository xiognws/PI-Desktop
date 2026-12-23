import { cp, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_DEPLOY_DIR = "D:\\PiExe";
export const WINDOWS_EXECUTABLE_NAME = "PI-Workspace.exe";

const RELEASE_DIR = fileURLToPath(
  new URL("../apps/desktop/release/", import.meta.url),
);
const OCCUPIED_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function listFiles(dir) {
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(fullPath)));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

async function hasOccupiedFile(dir) {
  let files;
  try {
    files = await listFiles(dir);
  } catch (error) {
    if (OCCUPIED_CODES.has(error?.code)) return true;
    throw error;
  }
  for (const file of files) {
    let handle;
    try {
      handle = await open(file, "r+");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      if (OCCUPIED_CODES.has(error?.code)) return true;
      throw error;
    } finally {
      await handle?.close();
    }
  }
  return false;
}

function logOccupied(destDir, log) {
  log(`[deploy] ${destDir} is occupied; skipping deployment.`);
}

/**
 * Deploy the single PI-Workspace.exe Windows package to D:\PiExe by default.
 * The destination directory is replaced only when it is not occupied.
 */
export async function deployWindowsOutput({
  sourceDir = RELEASE_DIR,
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

  const destExists = await pathExists(destDir);
  if (destExists) {
    const info = await stat(destDir);
    if (!info.isDirectory()) {
      logOccupied(destDir, log);
      return { status: "skipped", reason: "occupied" };
    }
    if (await hasOccupiedFile(destDir)) {
      logOccupied(destDir, log);
      return { status: "skipped", reason: "occupied" };
    }
  }

  const parentDir = path.dirname(destDir);
  if (!(await pathExists(parentDir))) {
    await mkdir(parentDir, { recursive: true });
  }
  const suffix = `${process.pid}-${Date.now()}`;
  const stagingDir = path.join(
    parentDir,
    `.${path.basename(destDir)}-staging-${suffix}`,
  );
  const backupDir = path.join(
    parentDir,
    `.${path.basename(destDir)}-backup-${suffix}`,
  );

  try {
    await mkdir(stagingDir, { recursive: true });
    await cp(artifactPath, path.join(stagingDir, WINDOWS_EXECUTABLE_NAME));
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }

  let movedExisting = false;
  if (destExists) {
    try {
      await rename(destDir, backupDir);
      movedExisting = true;
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true });
      if (OCCUPIED_CODES.has(error?.code)) {
        logOccupied(destDir, log);
        return { status: "skipped", reason: "occupied" };
      }
      throw error;
    }
  }

  try {
    await rename(stagingDir, destDir);
  } catch (error) {
    if (movedExisting) {
      await rename(backupDir, destDir).catch(() => undefined);
    }
    await rm(stagingDir, { recursive: true, force: true });
    if (OCCUPIED_CODES.has(error?.code)) {
      logOccupied(destDir, log);
      return { status: "skipped", reason: "occupied" };
    }
    throw error;
  }

  if (movedExisting) {
    await rm(backupDir, { recursive: true, force: true }).catch((error) => {
      log(`[deploy] Could not remove old deployment ${backupDir}: ${error.message}`);
    });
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
