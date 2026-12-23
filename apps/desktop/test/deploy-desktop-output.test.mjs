import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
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

test("deploys only PI-Workspace.exe and removes stale outputs", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await mkdir(path.join(sourceDir, "win-unpacked", "resources"), { recursive: true });
    await writeFile(path.join(sourceDir, "win-unpacked", "PI-Workspace.exe"), "unpacked");
    await writeFile(path.join(sourceDir, "PI-Workspace.exe"), "portable");
    await writeFile(path.join(sourceDir, "Pi-Workspace-Setup-1.0.0.exe"), "setup");
    await writeFile(path.join(sourceDir, "Pi-Workspace-Portable-1.0.0.zip"), "zip");

    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(destDir, "stale.txt"), "old");

    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      log: () => {},
    });
    assert.equal(result.status, "deployed");
    assert.equal(result.artifact, "PI-Workspace.exe");
    assert.equal(await readFile(path.join(destDir, "PI-Workspace.exe"), "utf8"), "portable");
    assert.deepEqual(await readdir(destDir), ["PI-Workspace.exe"]);
  });
});

test("skips deployment when the destination is occupied", async () => {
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
