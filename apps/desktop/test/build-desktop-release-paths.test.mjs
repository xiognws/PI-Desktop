import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LOCAL_WINDOWS_OUTPUT_DIR,
  assertOutputNotInUse,
  checkPathWritable,
} from "../../../scripts/build-desktop-release-paths.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-release-guard-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("local build output is isolated from the CI release directory", () => {
  // `apps/desktop/release` is produced by release pipelines from a clean
  // checkout and may host a running portable client; local builds must not
  // share it or electron-builder will wipe live binaries.
  assert.equal(path.basename(LOCAL_WINDOWS_OUTPUT_DIR), "release");
  assert.equal(
    path.basename(path.dirname(LOCAL_WINDOWS_OUTPUT_DIR)),
    "out",
  );
  assert.ok(
    !LOCAL_WINDOWS_OUTPUT_DIR.endsWith(path.join("apps", "desktop", "release")),
    "local output must not resolve to apps/desktop/release",
  );
});

test("checkPathWritable reports a missing path as writable", async () => {
  await withTempDir(async (root) => {
    const result = await checkPathWritable(path.join(root, "does-not-exist.bin"));
    assert.deepEqual(result, { writable: true });
  });
});

test("checkPathWritable reports an unlocked existing file as writable", async () => {
  await withTempDir(async (root) => {
    const target = path.join(root, "app.asar");
    await writeFile(target, "payload");
    const result = await checkPathWritable(target);
    assert.deepEqual(result, { writable: true });
  });
});

test("checkPathWritable reports a file held open elsewhere as locked", async () => {
  await withTempDir(async (root) => {
    const target = path.join(root, "app.asar");
    await writeFile(target, "payload");
    const holder = await open(target, "r+");
    try {
      const result = await checkPathWritable(target);
      if (!result.writable) {
        assert.ok(
          ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(result.code),
          `unexpected lock code: ${result.code}`,
        );
        return;
      }
      // POSIX advisory locks do not block a second open; the guard only has a
      // real signal on Windows, where a running image denies sharing.
      assert.equal(
        process.platform,
        "win32",
        "expected the lock to be detected on Windows",
      );
    } finally {
      await holder.close();
    }
  });
});

test("assertOutputNotInUse passes when the output tree is absent", async () => {
  await withTempDir(async (root) => {
    const outputDir = path.join(root, "out", "release");
    const logs = [];
    const result = await assertOutputNotInUse({
      outputDir,
      log: (message) => logs.push(message),
    });
    assert.deepEqual(result, { inUse: false });
    assert.equal(logs.length, 0);
  });
});

test("assertOutputNotInUse passes for an idle packaged output tree", async () => {
  await withTempDir(async (root) => {
    const outputDir = path.join(root, "out", "release");
    const resources = path.join(outputDir, "win-unpacked", "resources");
    await mkdir(resources, { recursive: true });
    await writeFile(path.join(resources, "app.asar"), "payload");

    const logs = [];
    const result = await assertOutputNotInUse({
      outputDir,
      log: (message) => logs.push(message),
    });
    assert.deepEqual(result, { inUse: false });
    assert.match(logs.join("\n"), /is writable; proceeding/);
  });
});

test("assertOutputNotInUse fails loudly when a running client holds the archive", async () => {
  await withTempDir(async (root) => {
    const outputDir = path.join(root, "out", "release");
    const resources = path.join(outputDir, "win-unpacked", "resources");
    await mkdir(resources, { recursive: true });
    const asar = path.join(resources, "app.asar");
    await writeFile(asar, "payload");

    const holder = await open(asar, "r+");
    try {
      let thrown;
      try {
        await assertOutputNotInUse({ outputDir, log: () => {} });
      } catch (error) {
        thrown = error;
      }
      if (!thrown) {
        assert.equal(
          process.platform,
          "win32",
          "expected the guard to reject a locked archive on Windows",
        );
        return;
      }
      assert.match(thrown.message, /is in use/);
      assert.match(
        thrown.message,
        /Close all running PI Workspace instances and retry\./,
      );
      assert.ok(
        thrown.message.includes(outputDir),
        "error must name the output directory",
      );
    } finally {
      await holder.close();
    }
  });
});
