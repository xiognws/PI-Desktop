import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_DEPLOY_DIR,
  WINDOWS_EXECUTABLE_NAME,
  deployWindowsOutput,
} from "../../../scripts/deploy-desktop-output.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-deploy-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("default deployment is D:\\PiExe with PI-Workspace.exe", () => {
  assert.equal(DEFAULT_DEPLOY_DIR, "D:\\PiExe");
  assert.equal(WINDOWS_EXECUTABLE_NAME, "PI-Workspace.exe");
});

test("deploys only PI-Workspace.exe and leaves unrelated destination files intact", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await mkdir(path.join(sourceDir, "win-unpacked", "resources"), { recursive: true });
    await writeFile(path.join(sourceDir, "win-unpacked", "PI-Workspace.exe"), "unpacked");
    await writeFile(path.join(sourceDir, "PI-Workspace.exe"), "portable");
    await writeFile(path.join(sourceDir, "Pi-Workspace-Setup-1.0.0.exe"), "setup");
    await writeFile(path.join(sourceDir, "Pi-Workspace-Portable-1.0.0.zip"), "zip");

    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(destDir, "keep-me.txt"), "user data");
    await writeFile(path.join(destDir, "PI-Workspace1.exe"), "older-user-copy");

    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      log: () => {},
    });
    assert.equal(result.status, "deployed");
    assert.equal(result.artifact, "PI-Workspace.exe");
    assert.equal(await readFile(path.join(destDir, "PI-Workspace.exe"), "utf8"), "portable");

    // Core guarantee: files the user put there survive untouched.
    assert.equal(await readFile(path.join(destDir, "keep-me.txt"), "utf8"), "user data");
    assert.equal(
      await readFile(path.join(destDir, "PI-Workspace1.exe"), "utf8"),
      "older-user-copy",
    );
    assert.deepEqual((await readdir(destDir)).sort(), [
      "PI-Workspace.exe",
      "PI-Workspace1.exe",
      "keep-me.txt",
    ]);
  });
});

test("replaces an existing PI-Workspace.exe with the new build", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await mkdir(sourceDir, { recursive: true });
    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(sourceDir, "PI-Workspace.exe"), "new-build");
    await writeFile(path.join(destDir, "PI-Workspace.exe"), "old-build");
    await writeFile(path.join(destDir, "keep-me.txt"), "user data");

    const result = await deployWindowsOutput({ sourceDir, destDir, log: () => {} });

    assert.equal(result.status, "deployed");
    assert.equal(await readFile(path.join(destDir, "PI-Workspace.exe"), "utf8"), "new-build");
    assert.equal(await readFile(path.join(destDir, "keep-me.txt"), "utf8"), "user data");
    // The temporary sibling is cleaned up, no leftovers next to the binary.
    assert.deepEqual((await readdir(destDir)).sort(), ["PI-Workspace.exe", "keep-me.txt"]);
  });
});

test("fails clearly when the source executable is missing and keeps the destination intact", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "missing");
    const destDir = path.join(root, "PiExe");
    await mkdir(sourceDir, { recursive: true });
    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(destDir, "PI-Workspace.exe"), "old-build");
    await writeFile(path.join(destDir, "keep-me.txt"), "user data");

    const logs = [];
    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      log: (message) => logs.push(message),
    });

    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "no-output");
    assert.match(logs.join("\n"), /No PI-Workspace\.exe build output found/);
    assert.match(logs.join("\n"), new RegExp(sourceDir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")));

    // Destination is untouched.
    assert.equal(await readFile(path.join(destDir, "PI-Workspace.exe"), "utf8"), "old-build");
    assert.equal(await readFile(path.join(destDir, "keep-me.txt"), "utf8"), "user data");
    assert.deepEqual((await readdir(destDir)).sort(), ["PI-Workspace.exe", "keep-me.txt"]);
  });
});

test("creates the destination directory when it does not exist yet", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "new", "PiExe");
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, "PI-Workspace.exe"), "portable");

    const result = await deployWindowsOutput({ sourceDir, destDir, log: () => {} });

    assert.equal(result.status, "deployed");
    assert.ok((await stat(destDir)).isDirectory());
    assert.equal(await readFile(path.join(destDir, "PI-Workspace.exe"), "utf8"), "portable");
  });
});

test("skips deployment when the destination path is occupied by a file", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, "PI-Workspace.exe"), "portable");
    await writeFile(destDir, "occupied");

    const logs = [];
    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      log: (message) => logs.push(message),
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "occupied");
    assert.equal(await readFile(destDir, "utf8"), "occupied");
    assert.match(logs.join("\n"), /occupied; skipping deployment/);
  });
});

test("skips deployment when there is no PI-Workspace.exe build output", async () => {
  await withTempDir(async (root) => {
    const logs = [];
    const result = await deployWindowsOutput({
      sourceDir: path.join(root, "missing"),
      destDir: path.join(root, "PiExe"),
      log: (message) => logs.push(message),
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "no-output");
    assert.match(logs.join("\n"), /No PI-Workspace\.exe build output/);
  });
});
