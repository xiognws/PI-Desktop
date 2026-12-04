#!/usr/bin/env node
/**
 * Fail fast when the ADR 0417 local inference runtime or GGUF model weights
 * were not staged.
 *
 * electron-builder copies `apps/desktop/resources/llama` to `<resources>/llama`
 * and `apps/desktop/resources/models` to `<resources>/models` on every
 * platform. Both directories are gitignored and staged locally: DLLs by
 * `scripts/fetch-llama-runtime.ps1`, and the weights from an external source
 * into `apps/desktop/resources/models`. Without either one the bundled router
 * silently falls back to rule-based routing, so both the `pack`/`dist` chain
 * and the standalone Windows packaging script call this check before doing
 * any work.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RESOURCES = join(REPO, "apps", "desktop", "resources");
const RUNTIME = join(RESOURCES, "llama");
const MODELS = join(RESOURCES, "models");
const FETCH_LOCAL_MODEL = join(REPO, "scripts", "fetch-local-model.ps1");
// The local-model helper is not part of the committed tree, so only mention it
// when it is actually available; otherwise point at the destination directly.
const WEIGHTS_REMEDY = existsSync(FETCH_LOCAL_MODEL)
  ? "run `powershell -ExecutionPolicy Bypass -File scripts/fetch-local-model.ps1` " +
    "or place a Qwen3-1.7B GGUF file (Q4_K_M, ~1.2 GB) in " +
    "`apps/desktop/resources/models/`."
  : "place a Qwen3-1.7B GGUF file (Q4_K_M, ~1.2 GB) in " +
    "`apps/desktop/resources/models/`.";
const REMEDY =
  "Run `powershell -ExecutionPolicy Bypass -File scripts/fetch-llama-runtime.ps1` " +
  "for the runtime and " + WEIGHTS_REMEDY + "\n";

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
  // Any non-empty GGUF quantisation is usable; do not hard-code a file name
  // because the staged quantisation (Q4_K_M / Q5_K_M / ...) may change.
  const hasWeights = existsSync(MODELS)
    && readdirSync(MODELS).some((name) =>
      name.toLowerCase().endsWith(".gguf") && statSync(join(MODELS, name)).size > 0);
  if (!hasWeights) {
    missing.push(join(MODELS, "*.gguf"));
  }
  if (missing.length === 0) return;

  process.stderr.write(`missing ${missing.join("\n")}\n${REMEDY}`);
  process.exit(3);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  assertLlamaRuntime();
}
