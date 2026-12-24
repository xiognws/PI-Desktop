#!/usr/bin/env node
/**
 * The single seam where the local build pipeline differs by platform.
 *
 * Windows is the platform this checkout was written on; Linux is the platform it
 * also has to build on. Keeping every difference — unpacked-tree name, pack
 * script, executable record, Electron cache layout — in this one pure module is
 * what keeps the two from bleeding into each other. Callers never branch on
 * `process.platform` themselves; they ask this module, passing the platform in
 * so a unit test can exercise every profile on any host.
 *
 * Windows values are the historical ones, byte for byte. Adding Linux must not
 * change a single Windows decision.
 */
import { homedir } from "node:os";
import { join } from "node:path";

/** Platforms the local pipeline knows how to pack. */
export const PACK_PLATFORMS = ["win32", "linux"];

/**
 * Where the Windows pack and dist lanes write their output by default.
 *
 * Kept outside the checkout so the unpacked tree lands on the delivery drive
 * (`C:\Pi\build\desktop-release\win-unpacked`) instead of under the repository
 * on D:. `PI_BUILD_OUTPUT` and `--out` still override it.
 */
export const WINDOWS_RELEASE_DIR = "C:\\Pi\\build\\desktop-release";

/** Electron's download-cache roots, from the platform's own conventions. */
function electronCacheRootsFor(platform, env, home) {
  if (platform === "win32") {
    return [
      join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "electron", "Cache"),
      join(env.APPDATA ?? join(home, "AppData", "Roaming"), "electron", "Cache"),
    ];
  }
  // Linux Electron uses XDG_CACHE_HOME/electron, falling back to ~/.cache/electron.
  // Honour ELECTRON_CACHE when a build sets it explicitly.
  const configured = env.ELECTRON_CACHE;
  const base = configured ?? join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "electron");
  return [base];
}

/** Archive name Electron puts in its cache for a given platform/arch. */
function electronZipNameFor(platform, version, arch) {
  const os = platform === "win32" ? "win32" : "linux";
  const cpu = arch === "arm64" ? "arm64" : "x64";
  return `electron-v${version}-${os}-${cpu}.zip`;
}

/**
 * The full pack profile for a platform.
 *
 * @param {string} platform  `process.platform` value
 * @param {object} options   `{ arch, env, home }`, all injectable for tests
 */
export function packProfile(platform, { arch = "x64", env = {}, home = "" } = {}) {
  if (platform === "win32") {
    return {
      platform,
      unpackedDir: "win-unpacked",
      defaultReleaseDir: WINDOWS_RELEASE_DIR,
      packScript: "package-windows.mjs",
      electronZipName: (version) => electronZipNameFor("win32", version, arch),
      electronCacheRoots: () => electronCacheRootsFor("win32", env, home),
      electronMarker: "electron.exe",
      electronPathTxt: "electron.exe",
      // Windows' own bsdtar understands zip and takes native paths: the `tar`
      // first on PATH there is MSYS tar, which reads `C:\...` as a remote host.
      electronExtractors: (zip, dir) => [
        { command: join(env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), args: ["-xf", zip, "-C", dir] },
      ],
      executable: (outputDir) => `${outputDir}/win-unpacked/Nubo.exe`,
    };
  }
  if (platform === "linux") {
    return {
      platform,
      unpackedDir: "linux-unpacked",
      defaultReleaseDir: "release",
      packScript: "package-linux.mjs",
      electronZipName: (version) => electronZipNameFor("linux", version, arch),
      electronCacheRoots: () => electronCacheRootsFor("linux", env, home),
      electronMarker: "electron",
      electronPathTxt: "electron",
      // Electron ships a *zip*, and GNU tar cannot read one. `unzip` is the
      // canonical Linux tool; bsdtar reads zip too where unzip is absent.
      electronExtractors: (zip, dir) => [
        { command: "unzip", args: ["-q", "-o", zip, "-d", dir] },
        { command: "bsdtar", args: ["-xf", zip, "-C", dir] },
      ],
      executable: () => null, // no single installed executable is recorded on Linux
    };
  }
  // macOS was never a local-pack lane (it has its own release script), but the
  // Electron resolver runs there too. Keep its historical non-Windows values so
  // adding Linux changes nothing for a Mac. The pack fields are intentionally
  // null: no local pack step exists on this platform.
  if (platform === "darwin") {
    return {
      platform,
      unpackedDir: null,
      defaultReleaseDir: "release",
      packScript: null,
      electronZipName: (version) => electronZipNameFor("win32", version, "x64"),
      electronCacheRoots: () => electronCacheRootsFor("win32", env, home),
      electronMarker: "electron",
      electronPathTxt: "Electron.app/Contents/MacOS/Electron",
      electronExtractors: (zip, dir) => [{ command: "tar", args: ["-xf", zip, "-C", dir] }],
      executable: () => null,
    };
  }
  return null;
}

/** Resolved profile for the host, or null on an unsupported platform. */
export function hostPackProfile(options = {}) {
  return packProfile(options.platform ?? process.platform, {
    arch: options.arch ?? process.arch,
    env: options.env ?? process.env,
    home: options.home ?? homedir(),
  });
}

/**
 * The `agent-browser` lock key for a platform, or null when nothing is pinned.
 *
 * The vendored AutoTest CLI is a native executable per platform, so which
 * download to stage is a platform fact like any other in this module. `null`
 * means the platform ships without a CLI; the pack lane, not this lookup,
 * decides whether that is acceptable.
 */
export function agentBrowserPlatformKey(platform, arch = "x64") {
  if (arch !== "x64") return null;
  if (platform === "win32") return "windows-x86_64";
  if (platform === "linux") return "linux-x86_64";
  return null;
}
