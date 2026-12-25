import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { validateManifest } from "@pi-desktop/plugin-sdk";

/**
 * Bundled ThinkRail plugin (`pi.thinkrail`).
 *
 * The plugin was vendored from another host, so it has to stay an ordinary
 * plugin here: the SDK validator accepts its manifest, the manifest targets
 * this host's engine only, and the files the runtime loads are actually in
 * the repository rather than dropped by an ignore rule.
 */

const read = (path) => readFileSync(resolve(path), "utf8");
const PLUGIN = "resources/plugins/pi.thinkrail";
const manifest = JSON.parse(read(`${PLUGIN}/manifest.json`));

test("the thinkrail manifest passes the plugin SDK validator", () => {
  assert.equal(manifest.id, "pi.thinkrail");
  const validation = validateManifest(manifest);
  assert.ok(validation.ok, validation.error);
});

test("the thinkrail manifest targets this host's engine only", () => {
  assert.equal(typeof manifest.engines.piDesktop, "string");
  assert.equal("nuboDesktop" in manifest.engines, false, "engines must not carry the other host's key");
});

test("the thinkrail runtime files the host loads are tracked and present", () => {
  for (const file of ["main.js", "package.json", "extensions/workflow-rule.mjs", "lib/vendor/yaml/dist/index.js"]) {
    assert.ok(existsSync(resolve(`${PLUGIN}/${file}`)), `${file} must ship with the plugin`);
  }
  // The host requires the vendored CommonJS entry from an ESM main process,
  // so the plugin directory has to stay explicitly CommonJS.
  assert.equal(JSON.parse(read(`${PLUGIN}/package.json`)).type, "commonjs");
});

test("the workflow rule keeps its narrowed work-request wording", () => {
  assert.match(read(`${PLUGIN}/extensions/workflow-rule.mjs`), /is not a work request/);
});
