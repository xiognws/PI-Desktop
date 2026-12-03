#!/usr/bin/env node
/**
 * Fail fast when the ADR 0417 local inference runtime was not staged.
 *
 * electron-builder copies `apps/desktop/resources/llama` to `<resources>/llama`
 * on every platform. The directory is gitignored and filled by
 * `scripts/fetch-llama-runtime.ps1`; without it the bundled router silently
 * cannot load llama.cpp, so both the `pack`/`dist` chain and the standalone
 * Windows packaging script call this check before doing any work.
 */
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = join(REPO, "apps", "desktop", "resources", "llama");
const REMEDY =
  "Run `powershell -ExecutionPolicy Bypass -File scripts/fetch-llama-runtime.ps1` first.\n";

export function assertLlamaRuntime() {
  const dlls = existsSync(RUNTIME)
    ? readdirSync(RUNTIME).filter((name) => name.toLowerCase().endsWith(".dll"))
    : [];
  const has = (name) => dlls.some((present) => present.toLowerCase() === name);
  const missing = [];
  if (!has("llama.dll")) missing.push(join(RUNTIME, "llama.dll"));
  if (!has("ggml.dll")) missing.push(join(RUNTIME, "ggml.dll"));
  // llama.cpp discovers its CPU backend by name at load time. A partial
  // staging that only has the three core DLLs passes the two checks above and
  // still dies with LoadLibrary error 126 on a clean bundle.
  if (!dlls.some((name) => /^ggml-cpu-.+\.dll$/i.test(name))) {
    missing.push(join(RUNTIME, "ggml-cpu-*.dll"));
  }
  if (missing.length === 0) return;

  process.stderr.write(`missing ${missing.join("\n")}\n${REMEDY}`);
  process.exit(3);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  assertLlamaRuntime();
}
