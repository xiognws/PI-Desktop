/**
 * `electron/autotest/service.ts` 的单元测试。
 *
 * 只测可判定的部分：目录/解释器解析、子进程环境、runtime.json 的原子写与清理、
 * 端口分配。真正的 uvicorn 拉起属于集成路径（需要 sidecar/Electron 环境），
 * 这里不覆盖。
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
  pickFreePort,
  removeRuntimeFile,
  resolvePythonRuntime,
  resolveServiceDir,
  writeRuntimeFile,
} = await import("../autotest/service.ts");
const { setPreferredPythonPath } = await import("../main/python-runtime.ts");

/** 造一个最小的仓库布局：源码服务 + 自带 python。 */
async function makeRepo(root, { python = true } = {}) {
  const moduleDir = join(root, "apps", "desktop", "electron", "autotest");
  await mkdir(join(moduleDir), { recursive: true });
  await mkdir(join(root, "services", "autotest", "src", "autotest", "api"), { recursive: true });
  await writeFile(join(root, "services", "autotest", "src", "autotest", "api", "server.py"), "# app\n");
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
  delete process.env.PI_DESKTOP_PYTHON;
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

test("buildServiceEnv 把 src、.deps、自带 site-packages 依次挂到 PYTHONPATH", () => {
  const env = buildServiceEnv(
    { exe: "/py/python.exe", home: "/py/runtime", sitePackages: "/py/site-packages" },
    "/svc",
    "/ws",
    "/db/platform.db",
    { PYTHONPATH: "/extra", PATH: "/bin" },
  );
  const sep = process.platform === "win32" ? ";" : ":";
  assert.deepEqual(env.PYTHONPATH.split(sep), [
    join("/svc", "src"),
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

test("writeRuntimeFile 原子写入，读取方看到完整 JSON，且不留临时文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "autotest-rt-"));
  try {
    const path = join(root, "autotest", "runtime.json");
    writeRuntimeFile(path, { port: 4012, pid: 42, workspace: join(root, "ws"), startedAt: "T" });
    const parsed = JSON.parse(await readFile(path, "utf8"));
    assert.equal(parsed.port, 4012);
    assert.equal(parsed.pid, 42);
    // 退出码不是证据，rename 也不是：Windows 上杀软/索引器可能让临时名在
    // rename 之后极短时间内仍然可见，所以给一个有界重试窗口，而不是断言
    // "此刻目录一定干净"。
    let leftovers = [];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      leftovers = (await readdir(join(root, "autotest"))).filter((name) => name.endsWith(".tmp"));
      if (leftovers.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(leftovers, []);
    removeRuntimeFile(path);
    assert.deepEqual(await readdir(join(root, "autotest")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pickFreePort 分配一个 loopback 端口", async () => {
  const port = await pickFreePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
});

test("AutotestService 初始状态是 stopped，runtimePath 落在本实例的 runtime/<pid> 下", async () => {
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    const service = new AutotestService({ dataDir: root });
    assert.deepEqual(service.state(), { status: "stopped", port: 0, error: "" });
    // 同一数据目录可以同时跑多个客户端：描述文件按实例放，两个实例不会互相
    // 覆盖端口，读取方也不会拿到别人（或已退出实例）的地址。
    assert.equal(
      service.runtimePath,
      join(root, "runtime", String(process.pid), "autotest", "runtime.json"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

test("没有 Python 时 start() 仍然走到 ready，只在日志里记一行 python unavailable", {
  skip: engineBinary ? false : "no pi-autotest build in target/ — integration case skipped",
}, async () => {
  clearEnv();
  const restore = withoutPython();
  process.env.PI_AUTOTEST_ENGINE = engineBinary;
  const root = await engineScratch();
  const logs = [];
  const { moduleDir } = await makeRepo(root, { python: false });
  const service = new AutotestService({
    dataDir: root,
    moduleDir,
    log: (message) => logs.push(message),
  });
  try {
    // 这次安装既没有 `resources/python`，机器上也没有解释器——正是没有 Python
    // 的安装包看到的样子。服务本体是 Rust 二进制，不该因此起不来。
    assert.equal(resolvePythonRuntime({ dataDir: root, moduleDir }), null);
    await service.start();

    const state = service.state();
    assert.equal(state.status, "ready", `start must not fail on a missing interpreter: ${state.error}`);
    assert.equal(state.error, "");
    assert.ok(state.port > 0);
    assert.ok(
      logs.some((line) => line.includes("python unavailable")),
      `the absence of an interpreter must be logged: ${logs.join(" | ")}`,
    );
    // 没有解释器时不能把 `AUTOTEST_PYTHON` 指给不存在的路径：服务自己会退回 PATH。
    assert.ok(!logs.some((line) => line.includes("no autotest engine binary")));

    // ready 的唯一凭据是描述文件，agent 侧就是靠它连上来的。
    const written = JSON.parse(await readFile(service.runtimePath, "utf8"));
    assert.equal(written.port, state.port);
    assert.equal(written.workspace, join(root, "autotest", "workspace"));
  } finally {
    await service.stop();
    restore();
    clearEnv();
    await rm(root, { recursive: true, force: true });
  }
});

test("没有引擎二进制也没有 Python 时不假装 ready，错误同时说明两件事", async () => {
  clearEnv();
  const restore = withoutPython();
  const root = await mkdtemp(join(tmpdir(), "autotest-svc-"));
  try {
    const { moduleDir } = await makeRepo(root, { python: false });
    const logs = [];
    const service = new AutotestService({
      dataDir: root,
      moduleDir,
      log: (message) => logs.push(message),
    });
    await service.start();
    const state = service.state();
    assert.equal(state.status, "failed");
    assert.match(state.error, /no autotest engine binary and no python runtime/);
    assert.ok(logs.some((line) => line.includes("python unavailable")));
  } finally {
    restore();
    clearEnv();
    await rm(root, { recursive: true, force: true });
  }
});

test("buildServiceEnv 在没有解释器时不设 PYTHONHOME，PYTHONPATH 只剩源码与依赖", () => {
  const env = buildServiceEnv(null, "/svc", "/ws", "/db/platform.db", { PYTHONPATH: "", PATH: "/bin" });
  const sep = process.platform === "win32" ? ";" : ":";
  assert.deepEqual(env.PYTHONPATH.split(sep), [join("/svc", "src"), join("/svc", ".deps")]);
  assert.equal(env.PYTHONHOME, undefined);
  assert.equal(env.PYTHONUTF8, "1");
  // 没有解释器 = 没有 uvicorn 服务可退；引擎在时不需要这两个字段中的任何一个。
  assert.equal(backendCommand(null, null, 4100), null);
  assert.deepEqual(backendCommand("/svc/pi-autotest", null, 4100), {
    command: "/svc/pi-autotest",
    args: ["--host", "127.0.0.1", "--port", "4100"],
  });
});
