#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const executableName = process.platform === "win32" ? "cargo.exe" : "cargo";
const rawCargoHome = process.env.CARGO_HOME?.trim();
const cargoHome = rawCargoHome?.replace(/^"(.*)"$/, "$1");

function findCargoOnPath() {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const executable = join(dir, executableName);
    if (existsSync(executable)) return executable;
  }
  return undefined;
}

function resolveCargoExecutable() {
  if (cargoHome) {
    const executable = join(cargoHome, "bin", executableName);
    if (!existsSync(executable)) {
      console.error(
        `[run-cargo] CARGO_HOME is set to "${cargoHome}" but "${executable}" does not exist.`,
      );
      process.exit(1);
    }
    return executable;
  }
  const defaultCargo = join(homedir(), ".cargo", "bin", executableName);
  return findCargoOnPath() ?? (existsSync(defaultCargo) ? defaultCargo : executableName);
}

const result = spawnSync(resolveCargoExecutable(), process.argv.slice(2), {
  env: process.env,
  stdio: "inherit",
});

if (result.error) {
  console.error(
    result.error.code === "ENOENT"
      ? "[run-cargo] cargo was not found. Set CARGO_HOME or add Rust's bin directory to PATH."
      : `[run-cargo] failed to start cargo: ${result.error.message}`,
  );
  process.exit(1);
}
if (result.signal) process.kill(process.pid, result.signal);
process.exit(result.status ?? 0);
