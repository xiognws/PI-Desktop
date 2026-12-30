import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_DEPLOY_DIR,
  DEPLOY_DIR_PREFIX,
  UNPACKED_DIR_NAME,
  WINDOWS_EXECUTABLE_NAME,
  deployWindowsOutput,
  formatDeployStamp,
} from "../../../scripts/deploy-desktop-output.mjs";

const STAMP = "20261230-190500";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-deploy-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A minimal stand-in for electron-builder's `win-unpacked` tree. */
async function writeUnpackedTree(root, executableContents = "unpacked") {
  const unpackedDir = path.join(root, "win-unpacked");
  await mkdir(path.join(unpackedDir, "resources", "app.asar.d"), { recursive: true });
  await writeFile(path.join(unpackedDir, WINDOWS_EXECUTABLE_NAME), executableContents);
  await writeFile(path.join(unpackedDir, "resources", "app.asar"), "asar-bytes");
  await writeFile(
    path.join(unpackedDir, "resources", "app.asar.d", "nested.txt"),
    "nested",
  );
  return unpackedDir;
}

function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

test("default deployment target and folder naming", () => {
  assert.equal(DEFAULT_DEPLOY_DIR, "D:\\PiExe");
  assert.equal(WINDOWS_EXECUTABLE_NAME, "PI-Workspace.exe");
  assert.equal(UNPACKED_DIR_NAME, "win-unpacked");
  assert.equal(DEPLOY_DIR_PREFIX, "PI-Workspace-");
});

test("deploy folder stamp is a local-time YYYYMMDD-HHmmss suffix", () => {
  assert.equal(formatDeployStamp(new Date(2026, 11, 30, 19, 5, 0)), "20261230-190500");
  assert.match(formatDeployStamp(), /^\d{8}-\d{6}$/);
});

test("deploys the whole win-unpacked tree into a timestamped folder", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await writeUnpackedTree(sourceDir);

    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(destDir, "keep-me.txt"), "user data");

    const logs = [];
    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      stamp: STAMP,
      log: (message) => logs.push(message),
    });

    assert.equal(result.status, "deployed");
    assert.equal(result.artifact, `PI-Workspace-${STAMP}`);
    assert.equal(result.executablePath, path.join(destDir, `PI-Workspace-${STAMP}`, WINDOWS_EXECUTABLE_NAME));
    // The deployed tree is the application itself, not just the launcher.
    assert.deepEqual((await readdir(result.deployDir)).sort(), [
      WINDOWS_EXECUTABLE_NAME,
      "resources",
    ]);
    assert.equal(
      await readFile(path.join(result.deployDir, "resources", "app.asar"), "utf8"),
      "asar-bytes",
    );
    assert.equal(
      await readFile(path.join(result.deployDir, "resources", "app.asar.d", "nested.txt"), "utf8"),
      "nested",
    );
    assert.equal(await readFile(result.executablePath, "utf8"), "unpacked");
    // Reported hash matches the deployed executable.
    assert.equal(result.sha256, sha256("unpacked"));
    assert.match(logs.join("\n"), new RegExp(`sha256 ${result.sha256}`));

    // Unrelated files and staging artifacts: nothing else is added to the root.
    assert.equal(await readFile(path.join(destDir, "keep-me.txt"), "utf8"), "user data");
    assert.deepEqual((await readdir(destDir)).sort(), [`PI-Workspace-${STAMP}`, "keep-me.txt"]);
  });
});

test("a second deploy never rewrites the first deployed folder", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await writeUnpackedTree(sourceDir, "first-build");
    const first = await deployWindowsOutput({ sourceDir, destDir, stamp: STAMP, log: () => {} });

    await writeFile(path.join(sourceDir, "win-unpacked", WINDOWS_EXECUTABLE_NAME), "second-build");
    const second = await deployWindowsOutput({
      sourceDir,
      destDir,
      stamp: "20261230-201500",
      log: () => {},
    });

    assert.equal(second.status, "deployed");
    assert.notEqual(second.deployDir, first.deployDir);
    assert.equal(await readFile(first.executablePath, "utf8"), "first-build");
    assert.equal(await readFile(second.executablePath, "utf8"), "second-build");
    assert.deepEqual((await readdir(destDir)).sort(), [
      `PI-Workspace-${STAMP}`,
      "PI-Workspace-20261230-201500",
    ]);
  });
});

test("skips and keeps the existing folder when the deploy name is already taken", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await writeUnpackedTree(sourceDir, "new-build");
    const existingDir = path.join(destDir, `PI-Workspace-${STAMP}`);
    await mkdir(existingDir, { recursive: true });
    await writeFile(path.join(existingDir, WINDOWS_EXECUTABLE_NAME), "old-build");

    const logs = [];
    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      stamp: STAMP,
      log: (message) => logs.push(message),
    });

    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "exists");
    assert.match(logs.join("\n"), /already exists; skipping deployment/);
    assert.equal(await readFile(path.join(existingDir, WINDOWS_EXECUTABLE_NAME), "utf8"), "old-build");
    assert.deepEqual((await readdir(destDir)).sort(), [`PI-Workspace-${STAMP}`]);
  });
});

test("skips deployment when the build has no win-unpacked executable", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, WINDOWS_EXECUTABLE_NAME), "portable-single-file");

    const logs = [];
    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      stamp: STAMP,
      log: (message) => logs.push(message),
    });

    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "no-output");
    assert.match(logs.join("\n"), /No win-unpacked\/PI-Workspace\.exe build output found/);
    assert.match(logs.join("\n"), new RegExp(sourceDir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")));
    // The single-file portable artifact is never deployed on its own.
    await assert.rejects(stat(destDir), { code: "ENOENT" });
  });
});

test("creates the deploy root when it does not exist yet", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "new", "PiExe");
    await writeUnpackedTree(sourceDir);

    const result = await deployWindowsOutput({ sourceDir, destDir, stamp: STAMP, log: () => {} });

    assert.equal(result.status, "deployed");
    assert.ok((await stat(result.deployDir)).isDirectory());
    assert.equal(await readFile(result.executablePath, "utf8"), "unpacked");
  });
});
