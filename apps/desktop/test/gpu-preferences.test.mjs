import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_GPU_PREFERENCES,
  isHardwareAccelerationDisabled,
  readGpuPreferences,
  setHardwareAccelerationDisabled,
} from "../electron/main/gpu-preferences.ts";

function makeDataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "gpu-preferences-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a missing preferences file reads as hardware acceleration enabled", (t) => {
  const dataDir = makeDataDir(t);
  assert.deepEqual(readGpuPreferences(dataDir), DEFAULT_GPU_PREFERENCES);
  assert.equal(isHardwareAccelerationDisabled(dataDir), false);
});

test("the disable flag round-trips through a write and a read", (t) => {
  const dataDir = makeDataDir(t);
  assert.equal(isHardwareAccelerationDisabled(dataDir), false);
  setHardwareAccelerationDisabled(dataDir, true);
  assert.equal(isHardwareAccelerationDisabled(dataDir), true);
  setHardwareAccelerationDisabled(dataDir, false);
  assert.equal(isHardwareAccelerationDisabled(dataDir), false);
});

test("a malformed preferences file reads as the default", (t) => {
  const dataDir = makeDataDir(t);
  writeFileSync(join(dataDir, "gpu-settings.json"), "not json", "utf8");
  assert.deepEqual(readGpuPreferences(dataDir), DEFAULT_GPU_PREFERENCES);
  assert.equal(isHardwareAccelerationDisabled(dataDir), false);
});

test("a non-boolean disable flag reads as the default", (t) => {
  const dataDir = makeDataDir(t);
  writeFileSync(
    join(dataDir, "gpu-settings.json"),
    JSON.stringify({ disableHardwareAcceleration: "yes" }),
    "utf8",
  );
  assert.deepEqual(readGpuPreferences(dataDir), DEFAULT_GPU_PREFERENCES);
});

test("a non-object preferences file reads as the default", (t) => {
  const dataDir = makeDataDir(t);
  writeFileSync(join(dataDir, "gpu-settings.json"), "[1, 2]", "utf8");
  assert.deepEqual(readGpuPreferences(dataDir), DEFAULT_GPU_PREFERENCES);
});

test("writing never leaves a temp file behind and produces readable JSON", (t) => {
  const dataDir = makeDataDir(t);
  setHardwareAccelerationDisabled(dataDir, true);
  assert.equal(existsSync(join(dataDir, "gpu-settings.json.tmp")), false);
  const onDisk = JSON.parse(readFileSync(join(dataDir, "gpu-settings.json"), "utf8"));
  assert.deepEqual(onDisk, { disableHardwareAcceleration: true });
});

test("writing preserves unknown keys from an existing file", (t) => {
  const dataDir = makeDataDir(t);
  writeFileSync(
    join(dataDir, "gpu-settings.json"),
    JSON.stringify({ disableHardwareAcceleration: false, futureOption: 1 }),
    "utf8",
  );
  setHardwareAccelerationDisabled(dataDir, true);
  const onDisk = JSON.parse(readFileSync(join(dataDir, "gpu-settings.json"), "utf8"));
  assert.equal(onDisk.disableHardwareAcceleration, true);
  assert.equal(onDisk.futureOption, 1);
});
