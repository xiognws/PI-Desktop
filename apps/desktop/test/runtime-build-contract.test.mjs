import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const desktopPackageUrl = new URL("../package.json", import.meta.url);
const dependencyBuild = "pnpm --filter \"@pi-desktop/desktop^...\" build";
const depsScript = "pnpm run build:deps";

const readScripts = async () => {
  const pkg = JSON.parse(await readFile(desktopPackageUrl, "utf8"));
  return pkg.scripts ?? {};
};

test("build:deps rebuilds every workspace dependency consumed by Electron", async () => {
  const scripts = await readScripts();

  assert.ok(
    (scripts["build:deps"] ?? "").includes(dependencyBuild),
    "build:deps must rebuild every workspace dependency consumed by Electron",
  );
});

test("desktop dev builds all workspace dependencies before Electron starts", async () => {
  const scripts = await readScripts();
  const predev = scripts.predev ?? "";
  const hostBuild =
    "node ../../scripts/run-cargo.mjs build --manifest-path ../../Cargo.toml -p host-core";

  assert.ok(predev.includes(depsScript), "predev must rebuild workspace dependencies");
  assert.ok(predev.includes(hostBuild), "predev must continue building host-core");
  assert.ok(
    predev.indexOf(depsScript) < predev.indexOf(hostBuild),
    "workspace dependency builds must complete before the desktop boot sequence continues",
  );
});

test("packaging scripts rebuild workspace dependencies before bundling", async () => {
  const scripts = await readScripts();
  const rendererBuild = "electron-vite build";

  for (const name of ["pack", "dist", "dist:mac", "dist:win", "dist:linux"]) {
    const script = scripts[name] ?? "";

    assert.ok(
      script.includes(depsScript),
      `${name} must rebuild workspace dependencies so packaging never consumes a stale dist/`,
    );
    assert.ok(
      script.indexOf(depsScript) < script.indexOf(rendererBuild),
      `${name} must rebuild workspace dependencies before ${rendererBuild}`,
    );
  }
});

// tsc -p exits 0 without emitting when a tsbuildinfo claims the project is
// up to date, even if dist/ is gone. Keeping the marker inside dist means
// losing the output also loses the marker, so the next build really rebuilds.
test("workspace packages keep their tsbuildinfo inside the output directory", async () => {
  const packages = ["shared", "i18n", "plugin-sdk", "plugin-devkit", "agent-runtime"];

  for (const name of packages) {
    const configUrl = new URL(`../../../packages/${name}/tsconfig.json`, import.meta.url);
    const config = JSON.parse(await readFile(configUrl, "utf8"));
    const { outDir, tsBuildInfoFile, composite } = config.compilerOptions ?? {};

    assert.equal(outDir, "dist", `${name} must emit into dist`);
    assert.ok(composite, `${name} is expected to stay a composite project`);
    assert.equal(
      tsBuildInfoFile,
      "dist/tsconfig.tsbuildinfo",
      `${name} must store tsbuildinfo inside dist so a removed dist forces a real rebuild`,
    );

    const pkgUrl = new URL(`../../../packages/${name}/package.json`, import.meta.url);
    const pkg = JSON.parse(await readFile(pkgUrl, "utf8"));
    assert.match(
      pkg.scripts?.clean ?? "",
      /rmSync\('dist'/,
      `${name} clean must remove dist (which now carries the tsbuildinfo)`,
    );
  }
});

test("Electron main defines __dirname from its ESM output location", async () => {
  const config = await readFile(new URL("../electron.vite.config.ts", import.meta.url), "utf8");
  assert.match(config, /"__dirname"\s*:\s*"import\.meta\.dirname"/);
});

// The desktop package is `type: module`, so without an explicit CJS format
// electron-vite emits the preloads as ESM and rewrites every entry to .mjs.
// Main loads them by their .cjs / .js names, so the app would start with no
// preload bridge at all.
test("preload entries stay CJS under the names Main loads", async () => {
  const config = await readFile(new URL("../electron.vite.config.ts", import.meta.url), "utf8");
  const preloadConfig = config.slice(
    config.indexOf("  preload: {"),
    config.indexOf("  renderer: {"),
  );

  assert.match(preloadConfig, /format:\s*"cjs"/);
  assert.match(preloadConfig, /\[name\]\.cjs/);
});

// A sandboxed preload cannot require any file but Electron itself. When two
// preload entries import the same module Rollup moves it into a shared chunk
// and every entry that needs it starts with `require("./chunks/…")`, which
// fails at load time and leaves the renderer without a bridge. Keep every
// module imported by the preloads owned by exactly one entry.
test("preload entries share no module between them", async () => {
  const entries = ["index", "plugin-panel", "autotest"];
  const owners = new Map();

  for (const entry of entries) {
    const source = await readFile(
      new URL(`../electron/preload/${entry}.ts`, import.meta.url),
      "utf8",
    );
    for (const match of source.matchAll(/^import[^;]*?from\s+"([^"]+)";/gm)) {
      const specifier = match[1];
      // Electron is provided by the runtime, so it never becomes a chunk.
      if (specifier === "electron" || specifier.startsWith("electron/")) continue;
      const previous = owners.get(specifier);
      assert.equal(
        previous,
        undefined,
        `${specifier} is imported by both ${previous} and ${entry} preloads; ` +
          "a shared chunk would break the sandboxed preload",
      );
      owners.set(specifier, entry);
    }
  }
});
