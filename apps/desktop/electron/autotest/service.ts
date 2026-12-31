/**
 * AutoTest workbench resources (Electron main side).
 *
 * ADR 0413 step D6: the engine is no longer a resident service. It starts only
 * for one request (`--stdio-call`) or one execution (`--stdio-exec`) and exits;
 * the workbench page is served from the packaged `ui/dist` on the privileged
 * `autotest://` origin and all reads and writes go through host-core IPC. No
 * listener, no health poll, no runtime.json descriptor is left behind.
 *
 * This module keeps the pure path/interpreter resolvers the dev tools and the
 * build still ask about, but `AutotestService` itself only answers whether the
 * bundle is present.
 *
 * Directory conventions under `<dataDir>`:
 *
 *   <dataDir>/AutoTest/                       framework checkout (user downloads it)
 *   <dataDir>/AutoTest/autotest-data/projects/  project data (AUTOTEST_WORKSPACE)
 *   <dataDir>/AutoTest/autotest-data/platform.db platform db (AUTOTEST_PLATFORM_DB)
 *   <dataDir>/autotest/                       legacy layout before the checkout exists
 *
 * main never pre-creates anything under `AutoTest`: `git clone` needs an empty
 * directory, and the host decides which layout is live.
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolvePythonRuntime as resolveSharedPythonRuntime } from "../main/python-runtime.ts";

/** 本模块所在目录，用于在源码仓库里定位 `services/autotest`（测试可覆盖）。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export type AutotestServiceStatus = "ready" | "failed";

export type AutotestServiceOptions = {
  /** Desktop 数据目录（`<userData>` 或 `NUBO_DATA_DIR`）。 */
  dataDir: string;
  /** 打包后是 `process.resourcesPath`；开发期可为空。 */
  resourcesPath?: string;
  /** 当前模块目录（`.../electron/autotest`），默认按本模块位置推导；测试可覆盖。 */
  moduleDir?: string;
  /**
   * `services/autotest` 的绝对路径。主进程用 `app.getAppPath()`（开发期）或
   * `<resources>/autotest`（打包后）解析后传下来：main 是打包产物，模块目录
   * 说明不了仓库布局（`out/main/chunks/...` 往上四级不是 `apps/desktop`）。
   */
  serviceDir?: string;
  /** 日志出口，默认静默。 */
  log?: (message: string) => void;
};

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
 * 找不到时返回 null：没有引擎二进制就没有可启动的后端（walkthrough 脚本据此报错）。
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

/**
 * 服务目录：调用方给的（主进程解析过的）优先，其次是打包内 `<resources>/autotest`，
 * 最后才是按本模块位置推的仓库布局。
 *
 * 最后那条只是兜底：main 是打包产物，`out/main/chunks/...` 往上四级并不是仓库根，
 * 所以它在 dev 里必错——调用方必须把 `serviceDir` 传下来，否则工作台会判定
 * 「bundle not found」。
 */
export function resolveServiceDir(options: AutotestServiceOptions): string | null {
  const moduleDir = options.moduleDir ?? MODULE_DIR;
  const candidates = [
    process.env.PI_AUTOTEST_SERVICE_DIR ?? "",
    options.serviceDir ?? "",
    options.resourcesPath ? join(options.resourcesPath, "autotest") : "",
    // 模块目录是 `<repo>/apps/desktop/electron/autotest`，源码在 `<repo>/services/autotest`。
    join(moduleDir, "..", "..", "..", "..", "services", "autotest"),
  ].filter((value) => value.trim().length > 0);
  for (const candidate of candidates) {
    // The Rust engine ships as a binary beside its prompts and pages; the
    // Python tree it replaced is gone, so those two markers are the whole
    // question.
    const engine = join(candidate, process.platform === "win32" ? "pi-autotest.exe" : "pi-autotest");
    if (existsSync(engine) || existsSync(join(candidate, "prompts"))) return candidate;
  }
  return null;
}

/**
 * agent-browser CLI：打包内是 `<resources>/agent-browser/agent-browser.exe`，
 * 开发期是 `apps/desktop/resources/agent-browser/`（由
 * `scripts/bundle-agent-browser.mjs` stage，不进 git）。env 覆盖排在最前，
 * 让执行器拿到路径即可 spawn，不必硬编码 `<resources>` 的位置。
 * 找不到时返回 null：没有 CLI 的通道必须报 unavailable，不能假通过。
 */
export function resolveAgentBrowser(options: AutotestServiceOptions): string | null {
  const moduleDir = options.moduleDir ?? MODULE_DIR;
  const exeName = process.platform === "win32" ? "agent-browser.exe" : "agent-browser";
  const repoRoot = join(moduleDir, "..", "..", "..", "..");
  const candidates = [
    process.env.AUTOTEST_AGENT_BROWSER ?? "",
    options.resourcesPath ? join(options.resourcesPath, "agent-browser", exeName) : "",
    join(repoRoot, "apps", "desktop", "resources", "agent-browser", exeName),
  ].filter((value) => value.trim().length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export type PythonRuntime = { exe: string; home: string; sitePackages: string };

/** 开发走查用的后端启动命令：引擎的 `--host --port` 模式，只给显式启动它的脚本调用。 */
export function backendCommand(
  engine: string | null,
  port: number,
): { command: string; args: string[] } | null {
  if (!engine) return null;
  return { command: engine, args: ["--host", "127.0.0.1", "--port", String(port)] };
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

/**
 * The host publishes its knowledge loopback port at `<dataDir>/runtime/knowledge-rpc.json`.
 * Read it best-effort: a missing or stale file just means the service has no
 * knowledge transport (fail-soft, like the rest of this module). The address is
 * checked against the recording host's own start time so a recycled PID from a
 * previous instance cannot hand us a dead port.
 */
export function readKnowledgeRpcAddress(
  dataDir: string,
  hostPid?: number,
  hostStartedAtMs?: number,
): string | null {
  try {
    const raw = readFileSync(join(dataDir, "runtime", "knowledge-rpc.json"), "utf8");
    const info = JSON.parse(raw) as { port?: number; pid?: number; started_at_ms?: number };
    if (!Number.isInteger(info.port) || (info.port as number) <= 0) return null;
    if (hostPid !== undefined && info.pid !== hostPid) return null;
    if (
      hostStartedAtMs !== undefined &&
      typeof info.started_at_ms === "number" &&
      info.started_at_ms < hostStartedAtMs
    ) {
      return null;
    }
    return `127.0.0.1:${info.port}`;
  } catch {
    return null;
  }
}

/** 解释器旁的运行环境：依赖放 `.deps`，有解释器时再挂上它自己的 home 与库目录。 */
export function buildServiceEnv(
  python: PythonRuntime | null,
  serviceDir: string,
  workspace: string,
  platformDb: string,
  parent: NodeJS.ProcessEnv = process.env,
  repoDir?: string,
  dataDir?: string,
): NodeJS.ProcessEnv {
  const pythonPath = [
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
    ...(repoDir ? { AUTOTEST_REPO_DIR: repoDir } : {}),
    ...(dataDir
      ? {
          AUTOTEST_DATA_DIR: dataDir,
          AUTOTEST_SETTINGS_FILE: join(dataDir, "autotest", "platform-settings.json"),
          // agent-browser 默认把 daemon socket/lock/state 写到 ~/.agent-browser
          // （C 盘用户目录）：违反数据根约定，受管 Windows 主机上还会 os error 5。
          // 服务子进程及其 spawn 的 CLI 都继承这个位置。
          AGENT_BROWSER_SOCKET_DIR: join(dataDir, "runtime", "agent-browser"),
        }
      : {}),
    ...(() => {
      // The autotest workflow reaches the moved knowledge implementation over
      // this loopback address. Absent file -> absent env -> the service falls
      // back to its own knowledge module, so an old host stays compatible.
      const address = dataDir ? readKnowledgeRpcAddress(dataDir) : null;
      return address ? { AUTOTEST_KNOWLEDGE_RPC: address } : {};
    })(),
    AUTOTEST_PARENT_PID: String(process.pid),
  };
  // 只有自带运行时才有 home；给用户自己的解释器设 `PYTHONHOME` 会直接把它弄坏，
  // 所以没有 home 时必须清掉，而不是留一个空串继承下去。
  if (python && python.home) env.PYTHONHOME = python.home;
  else delete env.PYTHONHOME;
  return env;
}

/**
 * Whether the workbench can be shown. There is no child process to start: the
 * host process owns every read and write, and the static bundle comes from the
 * install. Keeping the class (instead of deleting the callers) preserves the
 * existing status/attach/restart handshake in the shell.
 */
export class AutotestService {
  private readonly options: AutotestServiceOptions;

  constructor(options: AutotestServiceOptions) {
    this.options = options;
  }

  state(): { status: AutotestServiceStatus; port: number; error: string } {
    const dir = this.uiDistDir();
    if (!dir || !existsSync(join(dir, "index.html"))) {
      return {
        status: "failed",
        port: 0,
        error: "autotest workbench bundle not found in the install",
      };
    }
    // No port: there is no listener and no origin to keep across calls.
    return { status: "ready", port: 0, error: "" };
  }

  /** `<serviceDir>/ui/dist` — the page the `autotest://` handler serves. */
  uiDistDir(): string | null {
    const serviceDir = resolveServiceDir(this.options);
    return serviceDir ? join(serviceDir, "ui", "dist") : null;
  }

  async ensureStarted(): Promise<void> {
    // Nothing to start; the state is a filesystem check.
  }

  async start(): Promise<void> {
    await this.ensureStarted();
  }

  async restart(): Promise<void> {
    await this.ensureStarted();
  }

  async stop(): Promise<void> {
    // No child process, no runtime descriptor, no port to release.
  }
}
