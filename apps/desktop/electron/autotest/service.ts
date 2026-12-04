/**
 * Autotest 服务的生命周期（Electron main 侧）。
 *
 * 只做四件事：选目录/引擎 → 起服务 → 探活 → 原子写 `runtime.json`。
 * Agent 扩展（sidecar 内）读到 `runtime.json` 后直连 loopback，不经 main 转发。
 *
 * 服务本体是仓库自己的 `pi-autotest`（Rust，`crates/autotest-core`）：它负责平台
 * 的全部 73 条接口、SQLite 与工作台静态资源。解释器只在两处出现——脚本执行器
 * 跑用户的 pytest，以及 `.docx/.xlsx` 等容器格式抽文本——而且那两处由服务自己
 * 在用到时解决（`AUTOTEST_PYTHON` 缺失时退回 PATH，再缺就只让那一次调用报错）。
 * 所以 **Python 是可选的**：这里解析它、把结果交给服务、缺了记一行日志，但不
 * 拿它当启动前置条件。一个没有 Python 的安装包必须照样有健康检查、路由、知识库
 * 和配方册。
 *
 * 失败一律 fail-soft：服务起不来时应用照常使用，只是 autotest 工具会报连接失败。
 *
 * 目录约定（`<dataDir>` 是 Desktop 的数据目录，main 已导出为
 * `PI_DESKTOP_DATA_DIR`，sidecar 继承得到）:
 *
 *   <dataDir>/runtime/<pid>/autotest/runtime.json   { port, pid, workspace, startedAt }
 *   <dataDir>/autotest/workspace/      项目数据（AUTOTEST_WORKSPACE）
 *   <dataDir>/autotest/platform.db     平台库（AUTOTEST_PLATFORM_DB）
 *
 * 同一数据目录可以同时跑多个客户端，每个实例起自己的引擎、占自己的端口，
 * 所以 `runtime.json` 按实例放：两个实例写同一个文件会互相覆盖，读到的那份
 * 就指向别人（或已经退出的）监听端口。workspace 与平台库是共享数据，位置不变。
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolvePythonRuntime as resolveSharedPythonRuntime } from "../main/python-runtime.ts";
import { instanceRuntimeDir } from "../main/runtime/instance.ts";

/** 本模块所在目录，用于在源码仓库里定位 `services/autotest`（测试可覆盖）。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export type AutotestServiceStatus = "stopped" | "starting" | "ready" | "failed";

export type AutotestRuntime = {
  port: number;
  pid: number;
  workspace: string;
  startedAt: string;
};

export type AutotestServiceOptions = {
  /** Desktop 数据目录（`<userData>` 或 `PI_DESKTOP_DATA_DIR`）。 */
  dataDir: string;
  /** 打包后是 `process.resourcesPath`；开发期可为空。 */
  resourcesPath?: string;
  /** 当前模块目录（`.../electron/autotest`），默认按本模块位置推导；测试可覆盖。 */
  moduleDir?: string;
  /** 日志出口，默认静默。 */
  log?: (message: string) => void;
};

const HEALTH_TIMEOUT_MS = 25_000;
const HEALTH_POLL_MS = 400;
const STOP_GRACE_MS = 3_000;

function defaultLog(): void {
  // 静默：没有注入 logger 时不要把启动日志写进控制台。
}

/** Windows 上是 python.exe；其它平台是 bin/python3。 */
function interpreterIn(runtimeDir: string): string {
  return process.platform === "win32" ? join(runtimeDir, "python.exe") : join(runtimeDir, "bin", "python3");
}

/**
 * 服务二进制：打包内是 `<serviceDir>/pi-autotest(.exe)`（安装包把 `crates/autotest-core`
 * 的产物放在 `resources/autotest/`），开发期是仓库 `target/` 下的构建产物。
 * 找不到时返回 null，调用方退回 Python 服务。
 */
export function resolveEngineBinary(options: AutotestServiceOptions, serviceDir: string): string | null {
  const moduleDir = options.moduleDir ?? MODULE_DIR;
  const exeName = process.platform === "win32" ? "pi-autotest.exe" : "pi-autotest";
  const repoRoot = join(moduleDir, "..", "..", "..", "..");
  const candidates = [
    process.env.PI_AUTOTEST_ENGINE ?? "",
    join(serviceDir, exeName),
    options.resourcesPath ? join(options.resourcesPath, "autotest", exeName) : "",
    join(repoRoot, "target", "release", exeName),
    join(repoRoot, "target", "debug", exeName),
  ].filter((value) => value.trim().length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 服务源码目录：打包内 `<resources>/autotest`，开发期是仓库的 `services/autotest`。 */
export function resolveServiceDir(options: AutotestServiceOptions): string | null {
  const moduleDir = options.moduleDir ?? MODULE_DIR;
  const candidates = [
    process.env.PI_AUTOTEST_SERVICE_DIR ?? "",
    options.resourcesPath ? join(options.resourcesPath, "autotest") : "",
    // 模块目录是 `<repo>/apps/desktop/electron/autotest`，源码在 `<repo>/services/autotest`。
    join(moduleDir, "..", "..", "..", "..", "services", "autotest"),
  ].filter((value) => value.trim().length > 0);
  for (const candidate of candidates) {
    // The Rust engine ships as a binary beside its prompts and pages, and the
    // Python tree it replaced is gone — so a packaged install that carries
    // `pi-autotest.exe` has no `src/autotest/api/server.py` to test for, and the
    // service was reported missing on a directory that was right there. Either
    // layout counts now; the Python marker stays for older trees.
    const engine = join(candidate, process.platform === "win32" ? "pi-autotest.exe" : "pi-autotest");
    if (existsSync(engine) || existsSync(join(candidate, "prompts"))) return candidate;
    if (existsSync(join(candidate, "src", "autotest", "api", "server.py"))) return candidate;
  }
  return null;
}

export type PythonRuntime = { exe: string; home: string; sitePackages: string };

/** 要拉起的后端进程：自带引擎优先，其次是完全依赖解释器的 Python 服务。 */
export function backendCommand(
  engine: string | null,
  python: PythonRuntime | null,
  port: number,
): { command: string; args: string[] } | null {
  if (engine) return { command: engine, args: ["--host", "127.0.0.1", "--port", String(port)] };
  if (python) {
    return {
      command: python.exe,
      args: [
        "-m",
        "uvicorn",
        "autotest.api.server:app",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
    };
  }
  return null;
}

export type PythonRuntimeLookup = {
  /** `null` when no interpreter could be resolved — not an error, see below. */
  runtime: PythonRuntime | null;
  /** Why it is missing, for the log line and for the feature that needs it. */
  reason: string;
};

/**
 * 解释器：与主进程共用同一条解析链（用户显式指定 → 数据目录里的 venv → PATH →
 * 自带运行时）。
 *
 * 这里不再维护一份自己的顺序：两份规则曾经分叉——主进程跑工具用一个 Python、
 * autotest 用另一个，同一台机器上两套库各说各话。`python-runtime.ts` 是唯一答案，
 * autotest 只是把它提供的解释器转交给服务。
 *
 * 返回 `runtime: null` 是合法结果，不是故障：服务本体的健康检查、路由、知识库、
 * 配方册都不需要解释器，只有跑用例和抽容器文本需要。调用方据此决定是否把
 * `AUTOTEST_PYTHON` 传下去，而不是据此拒绝启动。
 */
export function resolvePythonRuntimeStatus(options: AutotestServiceOptions): PythonRuntimeLookup {
  const resolved = resolveSharedPythonRuntime({
    dataDir: options.dataDir,
    ...(options.resourcesPath ? { resourcesPath: options.resourcesPath } : {}),
    ...(options.moduleDir ? { moduleDir: options.moduleDir } : {}),
  });
  if (resolved.state !== "present") return { runtime: null, reason: resolved.reason };
  return {
    runtime: {
      exe: resolved.runtime.executable,
      home: resolved.runtime.home,
      sitePackages: resolved.runtime.sitePackages,
    },
    reason: "",
  };
}

/** 宽松版：只要解释器或 null。保留给调用方不关心原因的地方。 */
export function resolvePythonRuntime(options: AutotestServiceOptions): PythonRuntime | null {
  return resolvePythonRuntimeStatus(options).runtime;
}

/** 服务子进程的环境：依赖放 `.deps`；有解释器时再挂上它自己的 home 与库目录。 */
export function buildServiceEnv(
  python: PythonRuntime | null,
  serviceDir: string,
  workspace: string,
  platformDb: string,
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const pythonPath = [
    join(serviceDir, "src"),
    join(serviceDir, ".deps"),
    ...(python && python.sitePackages ? [python.sitePackages] : []),
    parent.PYTHONPATH ?? "",
  ]
    .filter((value) => value.length > 0)
    .join(process.platform === "win32" ? ";" : ":");
  const env: NodeJS.ProcessEnv = {
    ...parent,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    PYTHONPATH: pythonPath,
    AUTOTEST_WORKSPACE: workspace,
    // 平台库固定落在数据目录：服务以 `<resources>/autotest` 为 cwd 启动，
    // 不给这个变量就会写进安装目录。
    AUTOTEST_PLATFORM_DB: platformDb,
    AUTOTEST_PARENT_PID: String(process.pid),
  };
  // 只有自带运行时才有 home；给用户自己的解释器设 `PYTHONHOME` 会直接把它弄坏，
  // 所以没有 home 时必须清掉，而不是留一个空串继承下去。
  if (python && python.home) env.PYTHONHOME = python.home;
  else delete env.PYTHONHOME;
  return env;
}

/** 取一个本机空闲端口；服务固定 loopback，不对外暴露。 */
export async function pickFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("could not allocate a loopback port"));
      });
    });
  });
}

/** 先写临时文件再 rename：读的一方要么看到旧文件，要么看到完整的新文件。 */
export function writeRuntimeFile(path: string, runtime: AutotestRuntime): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(runtime, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

export function removeRuntimeFile(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // 退出路径上删不掉不算错误：下次启动会覆盖。
  }
}

async function probeHealth(port: number, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(Math.min(timeoutMs, 2_000)),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export class AutotestService {
  // 显式字段赋值：node --test 的类型剥离不支持参数属性语法。
  private readonly options: AutotestServiceOptions;
  private child: ChildProcess | null = null;
  private status: AutotestServiceStatus = "stopped";
  private port = 0;
  private error = "";

  constructor(options: AutotestServiceOptions) {
    this.options = options;
  }

  /**
   * `<dataDir>/runtime/<pid>/autotest/runtime.json` — this instance's own
   * descriptor. A sibling instance has its own file, so the reader always sees
   * the port of the engine that this process started.
   */
  get runtimePath(): string {
    return join(
      instanceRuntimeDir(this.options.dataDir),
      "autotest",
      "runtime.json",
    );
  }

  private get workspace(): string {
    return join(this.options.dataDir, "autotest", "workspace");
  }

  private get platformDbPath(): string {
    return join(this.options.dataDir, "autotest", "platform.db");
  }

  state(): { status: AutotestServiceStatus; port: number; error: string } {
    return { status: this.status, port: this.port, error: this.error };
  }

  /**
   * Start only when something actually needs the workbench.
   *
   * The service used to spawn an unsigned interpreter and open a loopback
   * listener during `app.whenReady`, before the window was even shown. Nothing
   * about the feature needs that: the first turn, the first panel open, or the
   * first workbench request are all early enough, and starting there keeps an
   * idle launch free of an interpreter process.
   */
  async ensureStarted(): Promise<void> {
    if (this.status === "ready") return;
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
  }

  private starting?: Promise<void>;

  async start(): Promise<void> {
    if (this.child || this.status === "ready") return;
    const log = this.options.log ?? defaultLog;
    this.status = "starting";

    const serviceDir = resolveServiceDir(this.options);
    if (!serviceDir) {
      this.fail(log, "autotest service sources not found (services/autotest or <resources>/autotest)");
      return;
    }

    // Python is optional. The platform service is our own Rust binary: it serves
    // health, routing, the knowledge base and the recipe library without an
    // interpreter, and resolves one per call when a feature actually runs user
    // pytest scripts or extracts text from a container format. Failing the whole
    // start on a missing interpreter turned "no Python in this install" into
    // "the whole workbench is unavailable", which is what a package built without
    // `resources/python` looked like.
    const python = resolvePythonRuntimeStatus(this.options);
    if (!python.runtime) log(`[autotest] python unavailable: ${python.reason}`);

    const engine = resolveEngineBinary(this.options, serviceDir);

    let port: number;
    try {
      port = await pickFreePort();
    } catch (error) {
      this.fail(log, `could not allocate a port: ${String(error)}`);
      return;
    }

    // The platform service is our own binary. It answers in tens of milliseconds
    // instead of the 2.4-3.0 s an interpreter needs to import uvicorn, and it is
    // signed by the same build as the rest of the app. The Python sources are the
    // fallback for a build that has no engine, which needs an interpreter of its
    // own — the one case where a missing Python is fatal.
    const backend = backendCommand(engine, python.runtime, port);
    if (!backend) {
      this.fail(log, `no autotest engine binary and no python runtime (${python.reason})`);
      return;
    }
    this.port = port;
    mkdirSync(this.workspace, { recursive: true });

    // `AUTOTEST_PYTHON` is handed over only when we have one: leaving it unset is
    // the service's own signal to fall back to `PATH`, and to report a missing
    // interpreter on the one request that needed it rather than at startup.
    const env = buildServiceEnv(python.runtime, serviceDir, this.workspace, this.platformDbPath);
    if (python.runtime) env.AUTOTEST_PYTHON = python.runtime.exe;
    const child = spawn(backend.command, backend.args, {
      cwd: serviceDir,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!engine) {
      // Only reached when the engine binary is missing from an install: the
      // Python sources still ship, so the workbench keeps working.
      log("[autotest] engine binary not found; falling back to the python service");
    }
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => log(`[autotest] ${String(chunk).trimEnd()}`));
    child.stderr?.on("data", (chunk: Buffer) => log(`[autotest] ${String(chunk).trimEnd()}`));
    child.on("exit", (code, signal) => {
      log(`[autotest] backend exited code=${String(code)} signal=${String(signal)}`);
      if (this.child === child) {
        this.child = null;
        if (this.status === "ready") {
          this.status = "failed";
          this.error = "backend exited";
        }
      }
    });
    child.on("error", (error) => {
      this.fail(log, `spawn failed: ${error.message}`);
    });

    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await probeHealth(port, HEALTH_POLL_MS)) {
        this.status = "ready";
        this.error = "";
        writeRuntimeFile(this.runtimePath, {
          port,
          pid: child.pid ?? 0,
          workspace: this.workspace,
          startedAt: new Date().toISOString(),
        });
        log(`[autotest] backend ready on 127.0.0.1:${port}`);
        return;
      }
      if (!this.child) return;
      await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
    }
    this.fail(log, "backend did not answer /api/health in time");
  }

  /**
   * 用户从「工作台不可用」提示里点重试时走这里：先收掉可能半启动的子进程，
   * 再完整走一次 start()。`starting` 状态下也允许调用——start() 的探活循环在
   * `this.child` 被清空后自己会退出，不会留下两个后端。
   */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async stop(): Promise<void> {
    removeRuntimeFile(this.runtimePath);
    const child = this.child;
    this.child = null;
    this.status = "stopped";
    if (!child || child.exitCode !== null) return;
    child.kill("SIGTERM");
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    // uvicorn 在 Windows 上不一定响应 SIGTERM；按进程树收掉，避免残留占端口。
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      return;
    }
    child.kill("SIGKILL");
  }

  private fail(log: (message: string) => void, message: string): void {
    this.status = "failed";
    this.error = message;
    removeRuntimeFile(this.runtimePath);
    log(`[autotest] ${message}`);
  }
}
