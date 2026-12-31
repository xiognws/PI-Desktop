import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  DEFAULT_PROFILE,
  HOST_NAME,
  parseProfile,
  resolveHostArtifacts,
} from "./sync-host-binary.mjs";

const repoRoot = path.join("D:", "Code", "PI-Desktop");
const targetDirectory = path.join("D:", "Rust", "target");

test("windows release host binary uses the .exe suffix and the real target dir", () => {
  const { built, destination } = resolveHostArtifacts({
    targetDirectory,
    repoRoot,
    platform: "win32",
  });

  assert.equal(built, path.join(targetDirectory, "release", `${HOST_NAME}.exe`));
  assert.equal(destination, path.join(repoRoot, "target", "release", `${HOST_NAME}.exe`));
});

test("debug profile maps to the debug subdirectory on both sides", () => {
  const { built, destination } = resolveHostArtifacts({
    targetDirectory,
    repoRoot,
    platform: "win32",
    profile: "debug",
  });

  assert.equal(built, path.join(targetDirectory, "debug", `${HOST_NAME}.exe`));
  assert.equal(destination, path.join(repoRoot, "target", "debug", `${HOST_NAME}.exe`));
});

test("posix host binary has no suffix", () => {
  const { built, destination } = resolveHostArtifacts({
    targetDirectory,
    repoRoot,
    platform: "linux",
  });

  assert.equal(built, path.join(targetDirectory, "release", HOST_NAME));
  assert.equal(destination, path.join(repoRoot, "target", "release", HOST_NAME));
});

test("destination stays inside the repo so the static reader path resolves", () => {
  const { destination } = resolveHostArtifacts({
    targetDirectory: path.join("E:", "elsewhere", "target"),
    repoRoot,
    platform: "win32",
  });

  assert.equal(
    path.dirname(destination),
    path.join(repoRoot, "target", "release"),
    "destination must not follow CARGO_TARGET_DIR",
  );
});

test("built follows CARGO_TARGET_DIR while destination does not", () => {
  const first = resolveHostArtifacts({ targetDirectory, repoRoot, platform: "win32" });
  const second = resolveHostArtifacts({
    targetDirectory: path.join("E:", "other-target"),
    repoRoot,
    platform: "win32",
  });

  assert.notEqual(first.built, second.built);
  assert.equal(first.destination, second.destination);
});

test("parseProfile defaults to release", () => {
  assert.equal(parseProfile([]), DEFAULT_PROFILE);
  assert.equal(parseProfile([]), "release");
});

test("parseProfile reads --profile <name>", () => {
  assert.equal(parseProfile(["--profile", "debug"]), "debug");
});

test("parseProfile rejects a missing value instead of silently defaulting", () => {
  assert.equal(parseProfile(["--profile"]), undefined);
  assert.equal(parseProfile(["--profile", "--verbose"]), undefined);
});
