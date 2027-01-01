#!/usr/bin/env node

/**
 * 构建 `host-core` 并把二进制同步到 electron-builder / dev 启动器读取的源路径。
 *
 * `apps/desktop/package.json` 的 `build.*.extraResources` 读的是
 * `<repo>/target/release/pi-desktop-host-core[.exe]`，dev 启动器读的是
 * `<repo>/target/debug/...`，但 cargo 的输出目录由 `CARGO_TARGET_DIR` 决定
 * （本机设成 `D:\Rust\target`）。变量一旦生效，那两条静态路径就再也不会被
 * cargo 更新，打包会静默复用仓库里留下的陈旧副本——包里一切新增的 host RPC
 * 都会缺失，而构建照样成功、校验照样通过。
 *
 * `bundle-autotest-engine.mjs` 已经为 autotest 引擎解决过同一个问题，所以这里
 * 复用它的 `resolveTargetDirectory`（`cargo metadata` → `CARGO_TARGET_DIR` →
 * `<repo>/target`），而不是另写一套解析。
 *
 * 本脚本只做「解析 + 同步 + 断言」，不调用 cargo：构建由调用方负责，重复构建
 * 会让打包多花几分钟。
 *
 * 用法：
 *   node scripts/sync-host-binary.mjs                 # release（默认）
 *   node scripts/sync-host-binary.mjs --profile debug # dev
 */

import { copyFileSync, mkdirSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveTargetDirectory } from "./bundle-autotest-engine.mjs";

/** 产出 host 二进制的 crate。 */
export const HOST_CRATE = "host-core";
/** 二进制名（Windows 下带 `.exe`）。 */
export const HOST_NAME = "pi-desktop-host-core";
/** 默认 cargo profile，同时也是 target 下的子目录名。 */
export const DEFAULT_PROFILE = "release";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const LOG = "[sync-host-binary]";

/**
 * 计算「cargo 产出位置」与「调用方读取位置」。
 *
 * 两者相等时说明 `CARGO_TARGET_DIR` 没生效，cargo 直接写在这些路径上，无需复制。
 *
 * @param {{
 *   targetDirectory: string,
 *   repoRoot: string,
 *   platform?: NodeJS.Platform,
 *   profile?: string,
 * }} options
 * @returns {{ built: string, destination: string }}
 */
export function resolveHostArtifacts({
  targetDirectory,
  repoRoot,
  platform = process.platform,
  profile = DEFAULT_PROFILE,
}) {
  const executable = platform === "win32" ? `${HOST_NAME}.exe` : HOST_NAME;
  return {
    built: path.join(targetDirectory, profile, executable),
    destination: path.join(repoRoot, "target", profile, executable),
  };
}

/**
 * 从 argv 解析 `--profile <name>`。
 *
 * @param {string[]} argv
 * @returns {string | undefined} 解析失败时返回 undefined
 */
export function parseProfile(argv) {
  const index = argv.indexOf("--profile");
  if (index === -1) return DEFAULT_PROFILE;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) return undefined;
  return value;
}

function fail(lines) {
  for (const line of lines) console.error(`${LOG} ${line}`);
  console.error(
    `${LOG} CARGO_TARGET_DIR is currently ${process.env.CARGO_TARGET_DIR ?? "<unset>"}; ` +
      "run the cargo build step for this profile first.",
  );
  return 1;
}

/**
 * 主流程：解析 → 复制 → 断言目标与源一致。
 *
 * @param {string[]} [argv]
 * @returns {number} 退出码
 */
export function main(argv = process.argv.slice(2)) {
  const profile = parseProfile(argv);
  if (profile === undefined) {
    return fail(["--profile requires a value, for example `--profile debug`"]);
  }

  const fallback = path.join(REPO_ROOT, "target");
  const { directory: targetDirectory, source: targetSource } = resolveTargetDirectory(
    undefined,
    fallback,
  );
  const { built, destination } = resolveHostArtifacts({
    targetDirectory,
    repoRoot: REPO_ROOT,
    profile,
  });

  let builtStat;
  try {
    builtStat = statSync(built);
  } catch {
    builtStat = undefined;
  }
  if (!builtStat?.isFile()) {
    return fail([
      `host binary is missing for profile "${profile}"; the cargo build step did not produce it`,
      `built: ${built}`,
      `destination: ${destination}`,
      `target directory from: ${targetSource}`,
    ]);
  }

  if (path.resolve(built) === path.resolve(destination)) {
    console.log(`${LOG} host binary built in place: ${destination}`);
    return 0;
  }

  try {
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(built, destination);
    // Windows 的 copyFile 会带上源 mtime；显式写同步时刻，目标时间戳才能表示
    // 「这份拷贝就是当前产物」，而不是继续显示成源文件的旧时间。
    const syncedAt = new Date();
    utimesSync(destination, syncedAt, syncedAt);
  } catch (error) {
    return fail([
      `failed to sync host binary: ${error.message}`,
      `built: ${built}`,
      `destination: ${destination}`,
      `target directory from: ${targetSource}`,
    ]);
  }

  let destinationStat;
  try {
    destinationStat = statSync(destination);
  } catch {
    destinationStat = undefined;
  }
  // 大小是最硬的判据：拷贝残缺、或源根本没更新，都会在这里露出来。
  if (destinationStat?.size !== builtStat.size) {
    return fail([
      `host binary size mismatch (destination ${destinationStat?.size ?? "<missing>"}, built ${builtStat.size})`,
      `built: ${built}`,
      `destination: ${destination}`,
      `target directory from: ${targetSource}`,
    ]);
  }

  console.log(
    `${LOG} host binary synced (${profile}): ${built} -> ${destination} (${builtStat.size} bytes)`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = main();
}
