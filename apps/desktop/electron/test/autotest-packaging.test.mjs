/**
 * 发布包契约：autotest 服务必须进 `extraResources`。
 *
 * 旧插件（`plugins/autotest` + 随包副本）删掉之后，发布版的 autotest 后端
 * 只剩 `services/autotest` 这一条路径。打包漏掉它时应用照常启动，只是所有
 * autotest 工具都报"连接失败"——这种失败在开发机上永远看不到，只能靠这条
 * 断言把它挡在打包前。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ELECTRON_DIST_CONFIG_ARG,
  describeElectronDistUnavailable,
  electronVersionMatches,
  resolveAutotestMode,
  resolveElectronDist,
  stripAutotestResources,
} from "../../../../scripts/autotest-package-mode.mjs";
import {
  resolveEngineArtifacts,
  resolveTargetDirectory,
} from "../../../../scripts/bundle-autotest-engine.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP = join(HERE, "..", "..");
const REPO = join(DESKTOP, "..", "..");
const SERVICE = join(REPO, "services", "autotest");

// 本地 Electron 兜底的落点：electron-builder 的 `-c.electronDist` 要的是解包目录。
const ELECTRON_DIST_DIR = join(REPO, "node_modules", "electron", "dist");

function desktopManifest() {
  return JSON.parse(readFileSync(join(DESKTOP, "package.json"), "utf8"));
}

/** `apps/desktop/package.json` 真实声明的 Electron 版本（范围或精确值）。 */
function declaredElectronVersion() {
  const manifest = desktopManifest();
  return manifest.devDependencies?.electron ?? manifest.dependencies?.electron;
}

/** 本 checkout 里实际装上的 Electron 版本。 */
function installedElectronVersion() {
  const manifest = JSON.parse(
    readFileSync(join(REPO, "node_modules", "electron", "package.json"), "utf8"),
  );
  return manifest.version;
}

function extraResources() {
  const manifest = JSON.parse(readFileSync(join(DESKTOP, "package.json"), "utf8"));
  return manifest.build.extraResources;
}

test("extraResources 把服务源码、托管页、e2e runner 与依赖打进 autotest/", () => {
  const entries = extraResources();
  const byTo = new Map(entries.map((entry) => [entry.to, entry.from]));

  // The Python engine that used to live here is replaced by `pi-autotest`
  // (`crates/autotest-core`), which the installer builds as a binary. Shipping
  // its sources only put a service nothing executes into every install.
  assert.equal(byTo.has("autotest/src"), false);
  // 固定提示词是运行时读的文件（`prompts/` 在 `src/` 之外），漏打包会让装出来的
  // 版本直接退化成"没有规则"的生成 —— 开发机上永远看不到。目录存在性一起断言。
  assert.equal(byTo.get("autotest/prompts"), "../../services/autotest/prompts");
  assert.ok(existsSync(join(SERVICE, "prompts", "case-design.md")));
  assert.equal(byTo.get("autotest/ui-shell"), "../../services/autotest/ui-shell");
  assert.equal(byTo.get("autotest/runner"), "../../services/autotest/runner");
  // `.deps` 是本机 `pip install --target` 的产物，不进 git；这里只要求配置存在，
  // 存在性检查留给打包机（缺了它会直接 fail，不会静默产出坏包）。
  assert.equal(byTo.get("autotest/.deps"), "../../services/autotest/.deps");
});

test("Vue 工作台产物随包发布，且打包链先构建它", () => {
  const manifest = JSON.parse(readFileSync(join(DESKTOP, "package.json"), "utf8"));
  const byTo = new Map(manifest.build.extraResources.map((entry) => [entry.to, entry.from]));

  // 后端只托管磁盘上真实存在的目录：不把 ui/dist 打进包，
  // 安装版就一直停在零构建的 ui-shell，Vue 版在工作台里永远看不到。
  assert.equal(byTo.get("autotest/ui/dist"), "../../services/autotest/ui/dist");
  // dist 是构建产物、不进 git，所以发布链必须自己生成它，否则 extraResources
  // 指向一个不存在的目录会让 electron-builder 直接失败在最后一步。
  const scripts = manifest.scripts;
  assert.ok(scripts["bundle:autotest-ui"], "缺少 bundle:autotest-ui 脚本");
  // 不变量：带自带 Python 的发布链（后端能跑）也必须带上 Vue 产物，
  // 否则装出来的是「服务在、界面退回 ui-shell」的半成品。
  for (const [lane, command] of Object.entries(scripts)) {
    if (!command.includes("bundle:python")) continue;
    assert.match(command, /bundle:autotest-ui/, `${lane} 带了 Python 却没构建 Vue 工作台`);
  }
  assert.ok(existsSync(join(SERVICE, "ui", "package.json")), "services/autotest/ui 不存在");
});

test("被声明的服务目录在仓库里真实存在", () => {
  // `src` 是已删除的 Python 引擎留下的目录，不再声明也不再随包；
  // 存在的三份是随包的提示词、回退页与 e2e runner。
  for (const name of ["prompts", "ui-shell", "runner"]) {
    assert.ok(existsSync(join(SERVICE, name)), `services/autotest/${name} 不存在`);
  }
});

test("resolveAutotestMode 默认带 autotest，显式开关覆盖，冲突报错", () => {
  assert.deepEqual(resolveAutotestMode([]), { withAutotest: true });
  assert.deepEqual(resolveAutotestMode(["win", "--dir"]), { withAutotest: true });
  assert.deepEqual(resolveAutotestMode(["--with-autotest"]), { withAutotest: true });
  assert.deepEqual(resolveAutotestMode(["win", "--no-autotest"]), { withAutotest: false });
  // 两个开关同时给，没有正确答案，必须报错而不是猜一个。
  assert.throws(
    () => resolveAutotestMode(["--with-autotest", "--no-autotest"]),
    /with-autotest/,
  );
  // 未知的相关参数不能被当成"没提 autotest"而悄悄放行。
  assert.throws(() => resolveAutotestMode(["--autotest"]), /autotest/);
});

test("stripAutotestResources 去掉所有 autotest 条目且不动其余条目", () => {
  const manifest = JSON.parse(
    readFileSync(join(DESKTOP, "package.json"), "utf8"),
  );
  const original = structuredClone(manifest.build);
  const stripped = stripAutotestResources(manifest.build);
  const isAutotest = (entry) =>
    entry.to.startsWith("autotest/") || entry.to === "pi-autotest.exe";
  const resources = (config, platform) =>
    (platform ? config[platform]?.extraResources : config.extraResources) ?? [];

  // 深拷贝语义：原配置不能被就地改掉。
  assert.deepEqual(manifest.build, original, "stripAutotestResources 改动了入参");

  // 顶层与 win 都必须真的被删过，避免断言在空数组上敷衍通过。
  assert.ok(
    resources(original).length > resources(stripped).length,
    "顶层没有删掉任何 autotest 条目",
  );
  assert.ok(
    resources(original, "win").length > resources(stripped, "win").length,
    "win 层没有删掉 pi-autotest.exe",
  );

  for (const platform of [undefined, "win", "mac", "linux"]) {
    const label = platform ?? "顶层";
    const before = resources(original, platform);
    const after = resources(stripped, platform);
    assert.equal(after.filter(isAutotest).length, 0, `${label} 仍残留 autotest 条目`);
    // host-core、icon、minigit、tray-icon 之类的条目逐条、按序原样保留。
    assert.deepEqual(after, before.filter((entry) => !isAutotest(entry)), `${label} 的非 autotest 条目被改动`);
  }

  assert.deepEqual(
    stripped.extraResources.map((entry) => entry.to),
    ["tray-icon.png", "in-app-providers", "agent-runtime", "skills", "gen-ui", "plugins", "plugins/com.autotest.workflow", "models.dev", "ocr"],
  );
  assert.deepEqual(
    stripped.win.extraResources.map((entry) => entry.to),
    ["bin/pi-desktop-host-core.exe", "app-icon.ico", "minigit"],
  );
});

test("带模式出包链先构建 autotest，no-autotest 链不构建", () => {
  const scripts = JSON.parse(
    readFileSync(join(DESKTOP, "package.json"), "utf8"),
  ).scripts;

  for (const lane of ["dist", "dist:win"]) {
    const command = scripts[lane];
    assert.ok(command, `缺少 ${lane} 脚本`);
    for (const step of ["bundle:autotest-engine", "bundle:autotest-ui"]) {
      const at = command.indexOf(step);
      assert.ok(at >= 0, `${lane} 没有 ${step}`);
      assert.ok(
        command.indexOf("electron-vite build") < at,
        `${lane} 的 ${step} 必须在 electron-vite 构建之后`,
      );
      assert.ok(
        at < command.indexOf("build-desktop-release"),
        `${lane} 的 ${step} 必须在出包脚本之前`,
      );
    }
  }

  const noAutotest = scripts["dist:win:no-autotest"];
  assert.ok(noAutotest, "缺少 dist:win:no-autotest 脚本");
  assert.match(noAutotest, /--no-autotest/, "no-autotest 链路没有透传 --no-autotest");
  // 不带 autotest 的包不该再花时间构建引擎与界面。
  assert.doesNotMatch(noAutotest, /bundle:autotest/);
});

test("resolveTargetDirectory 优先 cargo metadata，其次 CARGO_TARGET_DIR，最后 <repo>/target", () => {
  // 设置 CARGO_TARGET_DIR 的机器上，cargo 不往 <repo>/target 写；这里必须用
  // metadata 报告的真实目录，否则同步步骤会把产物留在别处。
  const fromMetadata = resolveTargetDirectory(
    JSON.stringify({ target_directory: "/cargo-metadata-target" }),
    "/repo/target",
    { CARGO_TARGET_DIR: "/env-target" },
  );
  assert.equal(fromMetadata.directory, resolve("/cargo-metadata-target"));
  assert.match(fromMetadata.source, /metadata/);

  // metadata 缺字段 / 输出被污染 / 命令失败时退到环境变量。
  for (const metadata of [undefined, "", "not json", JSON.stringify({})]) {
    const fromEnv = resolveTargetDirectory(metadata, "/repo/target", {
      CARGO_TARGET_DIR: "/env-target",
    });
    assert.equal(fromEnv.directory, resolve("/env-target"), `metadata=${metadata} 没退到环境变量`);
    assert.match(fromEnv.source, /CARGO_TARGET_DIR/);
  }

  // 环境变量带引号（Windows 手工设置时很常见）也不能把引号当路径。
  const quoted = resolveTargetDirectory(undefined, "/repo/target", {
    CARGO_TARGET_DIR: '"/env-target"',
  });
  assert.equal(quoted.directory, resolve("/env-target"));

  // 两者都没有时才用调用方给的兜底目录。
  const fallback = resolveTargetDirectory(undefined, "/repo/target", {});
  assert.equal(fallback.directory, resolve("/repo/target"));
  assert.match(fallback.source, /repo/);
});

test("resolveEngineArtifacts 按平台算出 cargo 产出与打包源路径", () => {
  const win = resolveEngineArtifacts({
    targetDirectory: "/cargo-metadata-target",
    repoRoot: "/repo",
    platform: "win32",
  });
  // 函数按入参原样拼接，不做 path.resolve；比较值也照原样 join，保持跨平台一致。
  assert.equal(win.built, join("/cargo-metadata-target", "release", "pi-autotest.exe"));
  // electron-builder 声明的源路径固定是 <repo>/target/release，这就是必须复制的原因。
  assert.equal(win.destination, join("/repo", "target", "release", "pi-autotest.exe"));

  const linux = resolveEngineArtifacts({
    targetDirectory: "/cargo-metadata-target",
    repoRoot: "/repo",
    platform: "linux",
  });
  assert.equal(linux.built, join("/cargo-metadata-target", "release", "pi-autotest"));
  assert.equal(linux.destination, join("/repo", "target", "release", "pi-autotest"));
});

test("bundle:autotest-engine 走带同步的脚本，且脚本文件存在", () => {
  const scripts = JSON.parse(
    readFileSync(join(DESKTOP, "package.json"), "utf8"),
  ).scripts;
  const command = scripts["bundle:autotest-engine"];
  assert.ok(command, "缺少 bundle:autotest-engine 脚本");
  // 裸调 cargo build 会让产物留在 CARGO_TARGET_DIR，extraResources 读到空气。
  assert.match(command, /bundle-autotest-engine\.mjs/);
  assert.ok(
    existsSync(join(REPO, "scripts", "bundle-autotest-engine.mjs")),
    "scripts/bundle-autotest-engine.mjs 不存在",
  );
});

// 发布机到 GitHub 不通时，electron-builder 会回源下载 Electron 并长时间静默卡死
// （electron-builder 的 electronGet 里有数百秒的静默等待）。以下断言锁住"直接复用
// 本地已解包的 dist"这条兜底路径，同时锁住它不会在版本不符时误用。
test("本地 unpacked Electron dist 与声明版本一致时被复用", () => {
  const expectedVersion = declaredElectronVersion();
  assert.ok(expectedVersion, "apps/desktop/package.json 没有声明 electron 依赖");
  const dist = resolveElectronDist({ repoRoot: REPO, expectedVersion });
  assert.ok(dist, `expectedVersion=${expectedVersion} 没有命中本地 dist`);
  // 追加给 electron-builder 的必须是解包目录本身，而不是 electron 包目录。
  assert.equal(dist.path, ELECTRON_DIST_DIR);
  assert.equal(dist.version, installedElectronVersion());
  assert.equal(electronVersionMatches(dist.version, expectedVersion), true);
  // 声明里是范围（形如 `^43.4.1`），调用方也可能直接传精确版本：两种写法都得命中，
  // 否则打包脚本会退回下载路径，兜底等于没写。
  assert.deepEqual(
    resolveElectronDist({ repoRoot: REPO, expectedVersion: dist.version }),
    dist,
  );
});

test("本地 dist 版本与声明不一致时返回 null 并说明原因", () => {
  const installed = installedElectronVersion();
  const major = Number(installed.split(".")[0]);
  const mismatches = ["0.0.1", `^${major + 1}.0.0`, "<1.0.0"];

  for (const expectedVersion of mismatches) {
    assert.equal(
      resolveElectronDist({ repoRoot: REPO, expectedVersion }),
      null,
      `expectedVersion=${expectedVersion} 竟然命中了本地 dist`,
    );
    // 打包日志要能区分"版本不符"和"缺目录"，否则排障只能靠猜。
    assert.match(
      describeElectronDistUnavailable({ repoRoot: REPO, expectedVersion }),
      /does not satisfy/,
      `expectedVersion=${expectedVersion} 的未复用原因不对`,
    );
  }
});

test("本地 dist 目录不存在时返回 null 并说明原因", () => {
  // `docs/` 是仓库里真实存在、但没有 node_modules/electron/dist 的目录。
  const withoutDist = join(REPO, "docs");
  assert.equal(existsSync(join(withoutDist, "node_modules", "electron", "dist")), false);
  const expectedVersion = declaredElectronVersion();

  assert.equal(resolveElectronDist({ repoRoot: withoutDist, expectedVersion }), null);
  assert.match(
    describeElectronDistUnavailable({ repoRoot: withoutDist, expectedVersion }),
    /package\.json/,
  );
});

test("build-desktop-release.mjs 把本地 dist 追加进 electron-builder argv", () => {
  const source = readFileSync(join(REPO, "scripts", "build-desktop-release.mjs"), "utf8");

  // 参数名本身是契约：写错就静默退回下载，兜底失效且无报错。
  assert.equal(ELECTRON_DIST_CONFIG_ARG, "-c.electronDist");
  assert.match(source, /resolveElectronDist\(\{ repoRoot, expectedVersion \}\)/);
  assert.match(source, /electronDist: reusing local unpacked dist \$\{dist\.version\} at \$\{dist\.path\}/);
  assert.match(source, /`\$\{ELECTRON_DIST_CONFIG_ARG\}=\$\{dist\.path\}`/);
  // 带 autotest 与不带 autotest 两条路径都要追加，漏一条就会在发布机上卡死。
  assert.equal(
    (source.match(/\.\.\.electronDistArgs/g) ?? []).length,
    2,
    "electronDist 只追加到了一条出包路径",
  );
});
