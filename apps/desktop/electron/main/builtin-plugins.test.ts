import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_MIRROR_MARKER,
  builtinMirrorName,
  ensureStableBuiltinPluginsDir,
  inheritsForeignEsmScope,
  isInsideTempDir,
} from "./builtin-plugins";

const roots: string[] = [];

function scratch(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function shippedPlugins(temp: string): string {
  const source = join(temp, "3OBWRKlaunch", "resources", "plugins");
  mkdirSync(join(source, "pi.theme.demo", "themes"), { recursive: true });
  writeFileSync(join(source, "pi.theme.demo", "manifest.json"), "{}", "utf8");
  writeFileSync(join(source, "pi.theme.demo", "themes", "demo.css"), ":root{}", "utf8");
  return source;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("bundled plugin mirror", () => {
  it("treats a path below the temporary directory as temporary", () => {
    expect(isInsideTempDir("/tmp/launch/resources/plugins", "/tmp")).toBe(true);
    expect(isInsideTempDir("/tmp", "/tmp")).toBe(true);
    expect(isInsideTempDir("/opt/app/resources/plugins", "/tmp")).toBe(false);
    // A sibling that merely shares the prefix must not count as inside.
    expect(isInsideTempDir("/tmpx/app/resources", "/tmp")).toBe(false);
  });

  it("uses a stable source directory as it is", () => {
    const root = scratch("builtin-stable-");
    const source = join(root, "install", "resources", "plugins");
    mkdirSync(source, { recursive: true });

    const result = ensureStableBuiltinPluginsDir({
      source,
      dataDir: join(root, "data"),
      version: "1.2.0",
      temp: join(root, "temp"),
    });

    expect(result).toEqual({ dir: source, mirrored: false });
  });

  it("reports the ESM package scope a checkout's plugins inherit", () => {
    const root = scratch("builtin-scope-");
    const source = join(root, "apps", "desktop", "resources", "plugins");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(root, "apps", "desktop", "package.json"), '{ "type": "module" }', "utf8");

    expect(inheritsForeignEsmScope(source)).toBe(true);
    expect(inheritsForeignEsmScope(join(root, "install", "resources", "plugins"))).toBe(false);
  });

  it("mirrors a checkout source so its plugins get a package scope of their own", () => {
    const root = scratch("builtin-checkout-");
    const source = join(root, "apps", "desktop", "resources", "plugins");
    mkdirSync(join(source, "local.demo"), { recursive: true });
    writeFileSync(join(root, "apps", "desktop", "package.json"), '{ "type": "module" }', "utf8");
    writeFileSync(join(source, "local.demo", "main.js"), "module.exports = {};", "utf8");
    const dataDir = join(root, "data");

    const result = ensureStableBuiltinPluginsDir({
      source,
      dataDir,
      version: "1.2.0",
      temp: join(root, "temp"),
    });

    const expected = join(dataDir, "plugins", "builtin", "1.2.0");
    expect(result).toEqual({ dir: expected, mirrored: true });
    expect(readFileSync(join(expected, "local.demo", "main.js"), "utf8")).toBe("module.exports = {};");
  });

  it("re-mirrors a checkout once a plugin file changes", () => {
    const root = scratch("builtin-checkout-edit-");
    const source = join(root, "apps", "desktop", "resources", "plugins");
    mkdirSync(join(source, "local.demo"), { recursive: true });
    writeFileSync(join(root, "apps", "desktop", "package.json"), '{ "type": "module" }', "utf8");
    const main = join(source, "local.demo", "main.js");
    writeFileSync(main, "module.exports = { version: 1 };", "utf8");
    const dataDir = join(root, "data");
    const options = { source, dataDir, version: "1.2.0", temp: join(root, "temp") };
    const mirrored = join(dataDir, "plugins", "builtin", "1.2.0");

    ensureStableBuiltinPluginsDir(options);
    expect(readFileSync(join(mirrored, "local.demo", "main.js"), "utf8")).toBe(
      "module.exports = { version: 1 };",
    );

    // A checkout is edited in place; the mirror must not keep serving old code.
    writeFileSync(main, "module.exports = { version: 2 };", "utf8");
    ensureStableBuiltinPluginsDir(options);
    expect(readFileSync(join(mirrored, "local.demo", "main.js"), "utf8")).toBe(
      "module.exports = { version: 2 };",
    );
  });

  it("mirrors a temporary source into the data directory and reuses it", () => {
    const root = scratch("builtin-mirror-");
    const temp = join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const source = shippedPlugins(temp);
    const dataDir = join(root, "data");
    const expected = join(dataDir, "plugins", "builtin", "1.2.0");

    const first = ensureStableBuiltinPluginsDir({ source, dataDir, version: "1.2.0", temp });
    expect(first).toEqual({ dir: expected, mirrored: true });
    expect(readFileSync(join(expected, BUILTIN_MIRROR_MARKER), "utf8").trim()).toBe("1.2.0");
    expect(readFileSync(join(expected, "pi.theme.demo", "themes", "demo.css"), "utf8")).toBe(":root{}");

    // A later launch from a fresh temporary directory reuses the mirror.
    rmSync(source, { recursive: true, force: true });
    const relaunched = shippedPlugins(temp);
    const second = ensureStableBuiltinPluginsDir({ source: relaunched, dataDir, version: "1.2.0", temp });
    expect(second).toEqual({ dir: expected, mirrored: true });
  });

  it("mirrors again for a new version instead of reusing the old one", () => {
    const root = scratch("builtin-version-");
    const temp = join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const source = shippedPlugins(temp);
    const dataDir = join(root, "data");

    ensureStableBuiltinPluginsDir({ source, dataDir, version: "1.2.0", temp });
    const upgraded = ensureStableBuiltinPluginsDir({ source, dataDir, version: "1.3.0", temp });

    expect(upgraded.dir).toBe(join(dataDir, "plugins", "builtin", "1.3.0"));
    expect(builtinMirrorName("1.3.0")).toBe("1.3.0");
    expect(builtinMirrorName("../evil version")).not.toContain("..");
  });

  it("falls back to the shipped source when the mirror cannot be written", () => {
    const root = scratch("builtin-fail-");
    const temp = join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const source = shippedPlugins(temp);
    const blockedDataDir = join(root, "blocked");
    // A file where the mirror root must be a directory makes the copy fail.
    writeFileSync(blockedDataDir, "", "utf8");
    const onWarn = vi.fn();

    const result = ensureStableBuiltinPluginsDir({
      source,
      dataDir: blockedDataDir,
      version: "1.2.0",
      temp,
      onWarn,
    });

    expect(result).toEqual({ dir: source, mirrored: false });
    expect(onWarn).toHaveBeenCalledTimes(1);
  });
});
