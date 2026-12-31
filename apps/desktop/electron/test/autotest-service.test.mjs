/**
 * `electron/autotest/service.ts` 的单元测试。
 *
 * 只测可判定的部分：目录/解释器解析、子进程环境、工作台 bundle 的可用性。
 * ADR 0413 step D6 之后没有常驻进程、端口或 runtime.json 可测。
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

const {
  AutotestService,
  backendCommand,
  buildServiceEnv,
  readKnowledgeRpcAddress,
  resolveAgentBrowser,
  resolvePythonRuntime,
  resolveServiceDir,
} = await import("../autotest/service.ts");
const { setPreferredPythonPath } = await import("../main/python-runtime.ts");

/** 造一个最小的仓库布局：源码服务 + 自带 python。 */
async function makeRepo(root, { python = true } = {}) {
  const moduleDir = join(root, "apps", "desktop", "electron", "autotest");
  await mkdir(join(moduleDir), { recursive: true });
  await mkdir(join(root, "services", "autotest", "prompts"), { recursive: true });
  const pythonRuntime = join(root, "apps", "desktop", "resources", "python", "runtime");
  if (python) {
    await mkdir(join(pythonRuntime, "bin"), { recursive: true });
    await mkdir(join(root, "apps", "desktop", "resources", "python", "site-packages"), { recursive: true });
    await writeFile(join(pythonRuntime, "python.exe"), "");
    await writeFile(join(pythonRuntime, "bin", "python3"), "");
  }
  return { moduleDir, pythonRuntime };
}

/**
 * 仓库里构建好的引擎二进制：真实服务是 Rust 写的，跑一次只要几百毫秒，
 * 所以「没有 Python 也能 ready」可以用真进程验证而不是靠桩。没构建过就跳过。
 */
const repoRoot = join(here, "..", "..", "..", "..");
const engineBinary = [
  process.env.PI_AUTOTEST_ENGINE ?? "",
  join(repoRoot, "target", "release", process.platform === "win32" ? "pi-autotest.exe" : "pi-autotest"),
  join(repoRoot, "target", "debug", process.platform === "win32" ? "pi-autotest.exe" : "pi-autotest"),
].find((candidate) => candidate && existsSync(candidate));

/** 让这台机器上「没有可用的 Python」：清空 PATH，且不允许退回自带运行时。 */
function withoutPython() {
  const saved = { PATH: process.env.PATH, strategy: process.env.PI_PYTHON_STRATEGY };
  process.env.PATH = "";
  process.env.PI_PYTHON_STRATEGY = "system";
  setPreferredPythonPath("");
  return () => {
    if (saved.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = saved.PATH;
    if (saved.strategy === undefined) delete process.env.PI_PYTHON_STRATEGY;
    else process.env.PI_PYTHON_STRATEGY = saved.strategy;
  };
}

/**
 * 引擎要在这里建自己的平台库。
 *
 * 不用 `os.tmpdir()`：这台机器的终端防护不允许该二进制在系统临时目录里创建
 * 数据库文件（`unable to open database file`），而项目树里可以。放在被 git 忽略的
 * `node_modules/.cache` 下，既不污染工作区，也不会在别处变成一条假失败。
 */
async function engineScratch() {
  return await mkdtemp(join(repoRoot, "node_modules", ".cache", "autotest-service-"));
}

function clearEnv() {
  delete process.env.PI_AUTOTEST_SERVICE_DIR;
  delete process.env.PI_AUTOTEST_ENGINE;
  delete process.env.NUBO_PYTHON;
  delete process.env.PI_AUTOTEST_PYTHON;
}

test("resolveServiceDir 按仓库布局定位 services/autotest", async () => {
  clearEnv();
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    const { moduleDir } = await makeRepo(root);
    assert.equal(resolveServiceDir({ dataDir: root, moduleDir }), join(root, "services", "autotest"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveServiceDir 在源码不存在时返回 null 而不是猜一个路径", async () => {
  clearEnv();
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    assert.equal(resolveServiceDir({ dataDir: root, moduleDir: root }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolvePythonRuntime 选自带 python，并带上 site-packages", async () => {
  clearEnv();
  // 没有这条，测试就会随机器的 PATH 变化：自带运行时只在“不优先用户解释器”时胜出。
  process.env.PI_PYTHON_STRATEGY = "bundled";
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    const { moduleDir } = await makeRepo(root);
    const runtime = resolvePythonRuntime({ dataDir: root, moduleDir });
    assert.ok(runtime);
    assert.ok(runtime.exe.includes(join("runtime", process.platform === "win32" ? "python.exe" : "bin")));
    assert.ok(runtime.sitePackages.endsWith(join("python", "site-packages")));
    assert.ok(runtime.home.endsWith("runtime"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolvePythonRuntime 没有自带环境也没有显式配置时返回 null", async () => {
  clearEnv();
  // 显式要求系统解释器：没有自带树可退，结果与机器上装了什么无关。
  process.env.PI_PYTHON_STRATEGY = "system";
  process.env.PATH = "";
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    assert.equal(resolvePythonRuntime({ dataDir: root, moduleDir: root }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildServiceEnv 把 .deps、自带 site-packages 依次挂到 PYTHONPATH", () => {
  const env = buildServiceEnv(
    { exe: "/py/python.exe", home: "/py/runtime", sitePackages: "/py/site-packages" },
    "/svc",
    "/ws",
    "/db/platform.db",
    { PYTHONPATH: "/extra", PATH: "/bin" },
  );
  const sep = process.platform === "win32" ? ";" : ":";
  assert.deepEqual(env.PYTHONPATH.split(sep), [
    join("/svc", ".deps"),
    "/py/site-packages",
    "/extra",
  ]);
  assert.equal(env.PYTHONHOME, "/py/runtime");
  assert.equal(env.AUTOTEST_WORKSPACE, "/ws");
  assert.equal(env.AUTOTEST_PLATFORM_DB, "/db/platform.db");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.PYTHONUTF8, "1");
});

test("restart 重新尝试启动，失败原因不会被吞掉", async () => {
  clearEnv();
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    const service = new AutotestService({ dataDir: root, moduleDir: root });
    await service.start();
    assert.equal(service.state().status, "failed");
    assert.match(service.state().error, /not found/);

    // 用户点「重试启动」：状态先回 stopped 再走一次 start()，仍旧失败但错误可读。
    await service.restart();
    assert.equal(service.state().status, "failed");
    assert.match(service.state().error, /not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("传入的 serviceDir 决定工作台位置：dev 的模块目录代表不了仓库", async () => {
  clearEnv();
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    // main 是打包产物，自己的目录在 `out/main/chunks/...`：往上四级是 `apps/`，
    // 不是仓库根，所以只按模块目录推导时 dev 必然报 bundle not found。
    const bundleDir = join(root, "apps", "desktop", "out", "main", "chunks");
    await mkdir(bundleDir, { recursive: true });
    const serviceDir = join(root, "services", "autotest");
    await mkdir(join(serviceDir, "prompts"), { recursive: true });

    const guessOnly = new AutotestService({ dataDir: root, moduleDir: bundleDir });
    assert.equal(guessOnly.state().status, "failed");

    const dist = join(serviceDir, "ui", "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "index.html"), "<html></html>");

    const withServiceDir = new AutotestService({ dataDir: root, moduleDir: bundleDir, serviceDir });
    assert.deepEqual(withServiceDir.state(), { status: "ready", port: 0, error: "" });
    assert.equal(withServiceDir.uiDistDir(), dist);
    assert.equal(resolveServiceDir({ dataDir: root, moduleDir: bundleDir, serviceDir }), serviceDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildServiceEnv 在没有解释器时不设 PYTHONHOME，PYTHONPATH 只剩依赖", () => {
  const env = buildServiceEnv(null, "/svc", "/ws", "/db/platform.db", { PYTHONPATH: "", PATH: "/bin" });
  const sep = process.platform === "win32" ? ";" : ":";
  assert.deepEqual(env.PYTHONPATH.split(sep), [join("/svc", ".deps")]);
  assert.equal(env.PYTHONHOME, undefined);
  assert.equal(env.PYTHONUTF8, "1");
  // 没有引擎二进制就没有可启动的后端；有引擎时是它的 dev `--host --port` 模式。
  assert.equal(backendCommand(null, 4100), null);
  assert.deepEqual(backendCommand("/svc/pi-autotest", 4100), {
    command: "/svc/pi-autotest",
    args: ["--host", "127.0.0.1", "--port", "4100"],
  });
});

test("resolveAgentBrowser 覆盖打包态、开发态与 env 覆盖，缺失时返回 null", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-browser-"));
  const moduleDir = join(root, "apps", "desktop", "electron", "autotest");
  const exeName = process.platform === "win32" ? "agent-browser.exe" : "agent-browser";
  await mkdir(moduleDir, { recursive: true });
  assert.equal(resolveAgentBrowser({ dataDir: root, moduleDir }), null);

  // 开发态：仓库内 stage 目录（不进 git，由 bundle 脚本生成）。
  const staged = join(root, "apps", "desktop", "resources", "agent-browser");
  await mkdir(staged, { recursive: true });
  await writeFile(join(staged, exeName), "");
  assert.equal(resolveAgentBrowser({ dataDir: root, moduleDir }), join(staged, exeName));

  // 打包态：<resources>/agent-browser/ 优先于开发态路径。
  const resourcesPath = join(root, "resources");
  const packaged = join(resourcesPath, "agent-browser", exeName);
  await mkdir(join(resourcesPath, "agent-browser"), { recursive: true });
  await writeFile(packaged, "");
  assert.equal(
    resolveAgentBrowser({ dataDir: root, moduleDir, resourcesPath }),
    packaged,
  );

  // env 覆盖排在最前，便于指向自定义/未打包的 CLI。
  const override = join(root, "custom-agent-browser.exe");
  await writeFile(override, "");
  const saved = process.env.AUTOTEST_AGENT_BROWSER;
  process.env.AUTOTEST_AGENT_BROWSER = override;
  try {
    assert.equal(
      resolveAgentBrowser({ dataDir: root, moduleDir, resourcesPath }),
      override,
    );
  } finally {
    if (saved === undefined) delete process.env.AUTOTEST_AGENT_BROWSER;
    else process.env.AUTOTEST_AGENT_BROWSER = saved;
  }
  await rm(root, { recursive: true, force: true });
});

test("buildServiceEnv 把 agent-browser socket 目录落到数据根，不写 C 盘用户目录", () => {
  const env = buildServiceEnv(
    null,
    "/svc",
    "/ws",
    "/db/platform.db",
    {},
    "/repo",
    "/data",
  );
  assert.equal(
    env.AGENT_BROWSER_SOCKET_DIR,
    join("/data", "runtime", "agent-browser"),
  );
  // 没有 dataDir 时不设置：宁可不写，也不能让 CLI 落一个相对路径。
  const noRoot = buildServiceEnv(null, "/svc", "/ws", "/db/platform.db", {});
  assert.equal(noRoot.AGENT_BROWSER_SOCKET_DIR, undefined);
});


test("readKnowledgeRpcAddress 读宿主知识端口并拒绝陈旧 pid/时间戳", async () => {
  const root = await mkdtemp(join(tmpdir(), "kb-rpc-env-"));
  const runtimeDir = join(root, "runtime");
  await mkdir(runtimeDir, { recursive: true });
  const portFile = join(runtimeDir, "knowledge-rpc.json");

  // No file -> null (fail-soft).
  assert.equal(readKnowledgeRpcAddress(root), null);

  await writeFile(
    portFile,
    JSON.stringify({ port: 48001, pid: 123, started_at_ms: 5000 }),
  );
  assert.equal(readKnowledgeRpcAddress(root), "127.0.0.1:48001");
  assert.equal(readKnowledgeRpcAddress(root, 123), "127.0.0.1:48001");
  // Wrong pid (recycled from a previous host) and older start time are refused.
  assert.equal(readKnowledgeRpcAddress(root, 999), null);
  assert.equal(readKnowledgeRpcAddress(root, 123, 6000), null);
  assert.equal(readKnowledgeRpcAddress(root, 123, 5000), "127.0.0.1:48001");

  // buildServiceEnv injects it into the service child environment.
  const env = buildServiceEnv(null, "/svc", "/ws", "/db/platform.db", {}, undefined, root);
  assert.equal(env.AUTOTEST_KNOWLEDGE_RPC, "127.0.0.1:48001");
  await rm(root, { recursive: true, force: true });
});

// ADR 0413 step D6: no child, no port, no descriptor. The workbench is a
// static bundle and the host process owns every read and write.
test("the service is a bundle check: ready with index.html, failed without it", async () => {
  clearEnv();
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    const { moduleDir } = await makeRepo(root, { python: false });
    const service = new AutotestService({ dataDir: root, moduleDir });
    const missing = service.state();
    assert.equal(missing.status, "failed");
    assert.match(missing.error, /bundle not found/);
    await service.start();
    assert.equal(service.state().status, "failed");

    const dist = join(root, "services", "autotest", "ui", "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "index.html"), "<html></html>");
    await service.restart();
    const ready = service.state();
    assert.deepEqual(ready, { status: "ready", port: 0, error: "" });
    await service.ensureStarted();
    assert.equal(service.state().status, "ready");

    // No runtime descriptor anywhere under the data directory, even after a
    // start/restart cycle: a reader cannot accidentally dial a dead engine.
    const found = [];
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.name === "runtime.json") found.push(path);
      }
    };
    await walk(root);
    assert.deepEqual(found, []);
    await service.stop();
    assert.equal(service.state().status, "ready");
  } finally {
    clearEnv();
    await rm(root, { recursive: true, force: true });
  }
});

test("no resident process: the service source spawns nothing and writes no runtime descriptor", async () => {
  const source = await readFile(join(here, "..", "autotest", "service.ts"), "utf8");
  // A source-level guard is the right level here: the behavior to prove is that
  // no code path can create a child process or a port file at all.
  assert.equal(/\bspawn\s*\(/.test(source), false);
  assert.equal(/\bwriteRuntimeFile\s*\(/.test(source), false);
  assert.equal(/\bprobeHealth\s*\(/.test(source), false);
  assert.equal(/\bpickFreePort\s*\(/.test(source), false);
});
