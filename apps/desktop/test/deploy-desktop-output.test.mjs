import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_DEPLOY_DIR,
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

test("default deployment directory is D:\\PiExe", () => {
  assert.equal(DEFAULT_DEPLOY_DIR, "D:\\PiExe");
});

test("deploys unpacked Windows output and packaged artifacts", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await mkdir(path.join(sourceDir, "win-unpacked", "resources"), { recursive: true });
    await writeFile(path.join(sourceDir, "win-unpacked", "PI-Desktop.exe"), "exe");
    await writeFile(
      path.join(sourceDir, "win-unpacked", "resources", "app.asar"),
      "asar",
    );
    await writeFile(path.join(sourceDir, "Pi-Workspace-Setup-1.0.0.exe"), "setup");
    await writeFile(path.join(sourceDir, "Pi-Workspace-Portable-1.0.0.exe"), "portable");
    await writeFile(path.join(sourceDir, "builder-debug.yml"), "debug");

    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(destDir, "stale.txt"), "old");

    const result = await deployWindowsOutput({
      sourceDir,
      destDir,
      log: () => {},
    });
    assert.equal(result.status, "deployed");
    assert.equal(
      await readFile(path.join(destDir, "PI-Desktop.exe"), "utf8"),
      "exe",
    );
    assert.equal(
      await readFile(path.join(destDir, "resources", "app.asar"), "utf8"),
      "asar",
    );
    assert.equal(
      await readFile(path.join(destDir, "Pi-Workspace-Setup-1.0.0.exe"), "utf8"),
      "setup",
    );
    assert.equal(
      await readFile(path.join(destDir, "Pi-Workspace-Portable-1.0.0.exe"), "utf8"),
      "portable",
    );
    await assert.rejects(readFile(path.join(destDir, "stale.txt")));
    await assert.rejects(readFile(path.join(destDir, "builder-debug.yml")));
  });
});

test("skips deployment when the destination is occupied", async () => {
  await withTempDir(async (root) => {
    const sourceDir = path.join(root, "release");
    const destDir = path.join(root, "PiExe");
    await mkdir(path.join(sourceDir, "win-unpacked"), { recursive: true });
    await writeFile(path.join(sourceDir, "win-unpacked", "PI-Desktop.exe"), "exe");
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

test("skips deployment when there is no Windows build output", async () => {
  await withTempDir(async (root) => {
    const logs = [];
    const result = await deployWindowsOutput({
      sourceDir: path.join(root, "missing"),
      destDir: path.join(root, "PiExe"),
      log: (message) => logs.push(message),
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "no-output");
    assert.match(logs.join("\n"), /No Windows build output/);
  });
});
