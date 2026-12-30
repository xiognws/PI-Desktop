#!/usr/bin/env node

/**
 * 构建 `pi-autotest` 引擎并把它同步到 electron-builder 声明的源路径。
 *
 * `apps/desktop/package.json` 的 `build.win.extraResources` 读的是
 * `<repo>/target/release/pi-autotest.exe`，但 cargo 的输出目录由
 * `CARGO_TARGET_DIR` 决定（本机设成 `D:\Rust\target`）。直调 cargo 时产物落在
 * 别处，`assertAutotestSources` 只判存在性，于是包里缺引擎而校验照样通过。
 * 所以这里显式解析真实的 `target_directory`，构建后复制到打包源路径，并且
 * 用 mtime 断言「这次真的产出了」，而不是拿一份陈旧拷贝充数。
 *
 * 只导出纯函数供单测使用，主流程仅在作为入口执行时运行。
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 产出 `pi-autotest` 的 crate。 */
export const ENGINE_CRATE = "autotest-core";
/** 二进制名（Windows 下带 `.exe`）。 */
export const ENGINE_NAME = "pi-autotest";

/** 允许的时钟误差：mtime 只要求不早于「启动时刻 - 2s」。 */
const MTIME_SLACK_MS = 2000;

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const RUN_CARGO = path.join(REPO_ROOT, "scripts", "run-cargo.mjs");
const MANIFEST = path.join(REPO_ROOT, "Cargo.toml");
const LOG = "[bundle-autotest-engine]";

/**
 * `CARGO_TARGET_DIR` / `target_directory` 可能带引号或空白（Windows 上手工
 * 设置环境变量时很常见），统一洗成裸路径；空值一律当没设置。
 */
function normalizeDirectory(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/^"(.*)"$/, "$1").trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * 解析 cargo 的真实输出目录，并保留来源用于诊断。
 *
 * 顺序：`cargo metadata` 的 `target_directory` → `CARGO_TARGET_DIR` →
 * `fallback`（调用方传 `<repo>/target`）。
 *
 * @param {string | object | undefined} metadataJson `cargo metadata --format-version 1 --no-deps` 的原始输出或已解析对象
 * @param {string} fallback 两边都拿不到时的兜底目录
 * @param {NodeJS.ProcessEnv} [env] 便于单测注入的环境
 * @returns {{ directory: string, source: string }}
 */
export function resolveTargetDirectory(metadataJson, fallback, env = process.env) {
  let metadata = metadataJson;
  if (typeof metadataJson === "string") {
    try {
      metadata = JSON.parse(metadataJson);
    } catch {
      // metadata 输出被别的东西污染时不能硬用，交给后面的回退链。
      metadata = undefined;
    }
  }

  const fromMetadata = normalizeDirectory(metadata?.target_directory);
  if (fromMetadata) {
    return { directory: path.resolve(fromMetadata), source: "cargo metadata target_directory" };
  }

  const fromEnv = normalizeDirectory(env?.CARGO_TARGET_DIR);
  if (fromEnv) {
    return { directory: path.resolve(fromEnv), source: "CARGO_TARGET_DIR" };
  }

  return { directory: path.resolve(fallback), source: "default <repo>/target" };
}

/**
 * 计算「cargo 产出位置」与「electron-builder 声明的源位置」。
 *
 * @param {{ targetDirectory: string, repoRoot: string, platform?: NodeJS.Platform }} options
 * @returns {{ built: string, destination: string }}
 */
export function resolveEngineArtifacts({ targetDirectory, repoRoot, platform = process.platform }) {
  const executable = platform === "win32" ? `${ENGINE_NAME}.exe` : ENGINE_NAME;
  return {
    built: path.join(targetDirectory, "release", executable),
    destination: path.join(repoRoot, "target", "release", executable),
  };
}

function runCargo(args, { capture = false } = {}) {
  return spawnSync(process.execPath, [RUN_CARGO, ...args], {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
}

function probeTargetDirectory() {
  const fallback = path.join(REPO_ROOT, "target");
  const result = runCargo(["metadata", "--format-version", "1", "--no-deps"], { capture: true });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr ?? "").trim();
    console.warn(
      `${LOG} warning: \`cargo metadata\` failed${detail ? `: ${detail}` : ""}; falling back to CARGO_TARGET_DIR / <repo>/target`,
    );
    return resolveTargetDirectory(undefined, fallback);
  }
  const resolved = resolveTargetDirectory(result.stdout, fallback);
  // stdout 有输出却解析不出目录，说明格式和预期不一致，值得留一条可诊断的痕迹。
  if (resolved.source !== "cargo metadata target_directory") {
    console.warn(`${LOG} warning: \`cargo metadata\` returned no target_directory; using ${resolved.source}`);
  }
  return resolved;
}

function fail(lines) {
  for (const line of lines) console.error(`${LOG} ${line}`);
  console.error(
    `${LOG} check CARGO_TARGET_DIR (currently ${process.env.CARGO_TARGET_DIR ?? "<unset>"}) and that the copy step ran.`,
  );
  return 1;
}

/**
 * 主流程：构建 → 同步 → 用 mtime 证明这次真的产出了。
 *
 * @returns {number} 退出码
 */
export function main() {
  // 先记时刻再动手：后面用它区分「本次产出」与「上一轮留下的陈旧文件」。
  const startedAt = Date.now();
  const { directory: targetDirectory, source: targetSource } = probeTargetDirectory();
  const { built, destination } = resolveEngineArtifacts({ targetDirectory, repoRoot: REPO_ROOT });

  const build = runCargo([
    "build",
    "--release",
    "--manifest-path",
    MANIFEST,
    "-p",
    ENGINE_CRATE,
  ]);
  if (build.error) {
    return fail([`failed to start cargo: ${build.error.message}`, `built: ${built}`, `destination: ${destination}`]);
  }
  if (build.status !== 0) {
    return fail([
      `cargo build exited with ${build.status ?? "a signal"}`,
      `built: ${built}`,
      `destination: ${destination}`,
      `target directory from: ${targetSource}`,
    ]);
  }

  const copied = path.resolve(built) !== path.resolve(destination);
  try {
    if (copied) {
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(built, destination);
      // Windows 的 copyFile 会把源文件的 mtime 一起带过来，陈旧产物复制后
      // 时间戳依旧不变；把同步时刻显式写到目标上，下面的新鲜度断言才能真正
      // 证明这次拷过，而不是撞上一份上一轮遗留的文件。
      const syncedAt = new Date();
      utimesSync(destination, syncedAt, syncedAt);
      console.log(`${LOG} engine artifact synced: ${built} -> ${destination}`);
    } else {
      console.log(`${LOG} engine artifact built in place: ${destination}`);
    }
  } catch (error) {
    return fail([
      `failed to sync engine artifact: ${error.message}`,
      `built: ${built}`,
      `destination: ${destination}`,
      `target directory from: ${targetSource}`,
    ]);
  }

  let stat;
  try {
    stat = statSync(destination);
  } catch {
    stat = undefined;
  }
  if (!stat?.isFile()) {
    return fail([
      `engine artifact is missing after the build`,
      `built: ${built}`,
      `destination: ${destination}`,
      `target directory from: ${targetSource}`,
    ]);
  }
  // 只有真的复制过才有「陈旧」风险：`built === destination` 时目标就是 cargo
  // 的产物本身，cargo 报 fresh 不会刷新 mtime，按 mtime 判会误杀成功构建。
  if (copied) {
    let builtSize;
    try {
      builtSize = statSync(built).size;
    } catch {
      builtSize = undefined;
    }
    // 大小不符说明拷到的是残缺或过期产物，比时间戳更硬。
    if (builtSize !== stat.size) {
      return fail([
        `engine artifact size mismatch (destination ${stat.size}, built ${builtSize ?? "<missing>"})`,
        `built: ${built}`,
        `destination: ${destination}`,
        `target directory from: ${targetSource}`,
      ]);
    }
    if (stat.mtimeMs < startedAt - MTIME_SLACK_MS) {
      return fail([
        `engine artifact at destination is stale (mtime ${new Date(stat.mtimeMs).toISOString()}, build started ${new Date(startedAt).toISOString()})`,
        `built: ${built}`,
        `destination: ${destination}`,
        `target directory from: ${targetSource}`,
      ]);
    }
  }


  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = main();
}
