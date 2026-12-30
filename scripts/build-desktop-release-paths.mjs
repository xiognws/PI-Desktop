import { open, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Local Windows build output directory.
 *
 * Deliberately isolated from `apps/desktop/release`, which release pipelines
 * produce from a clean checkout. Users launch the portable client out of a
 * deploy directory (for example `D:\PiExe`); pointing local builds at the same
 * tree let electron-builder wipe the running binary before failing on a locked
 * `app.asar`.
 */
export const LOCAL_WINDOWS_OUTPUT_DIR = fileURLToPath(
  new URL("../apps/desktop/out/release", import.meta.url),
);

/** Windows error codes that mean "another process holds this file open". */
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

/**
 * Report whether `filePath` can be opened for writing by this process.
 *
 * Returns `{ writable: true }` when the path is missing or writable, and
 * `{ writable: false, code }` when another process holds a lock. Any other
 * filesystem error is re-thrown: a permission problem on a path we do not own
 * is not an "in use" signal and must stay visible.
 */
export async function checkPathWritable(filePath) {
  try {
    const handle = await open(filePath, "r+");
    await handle.close();
    return { writable: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { writable: true };
    if (OCCUPIED_CODES.has(error?.code)) {
      return { writable: false, code: error.code };
    }
    throw error;
  }
}

/**
 * Fail before any destructive step when the local output tree is still held by
 * a running client. Without this guard electron-builder deletes the Electron
 * runtime first and only then aborts on the locked archive, leaving a
 * half-destroyed `out/release` behind.
 */
export async function assertOutputNotInUse({
  outputDir = LOCAL_WINDOWS_OUTPUT_DIR,
  log = console.log,
} = {}) {
  if (!(await pathExists(outputDir))) return { inUse: false };

  const probe = path.join(outputDir, "win-unpacked", "resources", "app.asar");
  const { writable, code } = await checkPathWritable(probe);
  if (!writable) {
    throw new Error(
      `${outputDir} is in use (${code}): ${probe} is locked by another process. Close all running PI Workspace instances and retry.`,
    );
  }
  log(`[build] Output ${outputDir} is writable; proceeding.`);
  return { inUse: false };
}
