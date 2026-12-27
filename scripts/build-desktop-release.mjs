import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import process from "node:process";
import {
  LOCAL_WINDOWS_OUTPUT_DIR,
  assertOutputNotInUse,
} from "./build-desktop-release-paths.mjs";
import { deployWindowsOutput } from "./deploy-desktop-output.mjs";

export { LOCAL_WINDOWS_OUTPUT_DIR, assertOutputNotInUse };

const forwardedArgs = process.argv.slice(2);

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
    "-c.extraMetadata.piDistribution=portable",
    `-c.directories.output=${LOCAL_WINDOWS_OUTPUT_DIR}`,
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
  ]);
}
