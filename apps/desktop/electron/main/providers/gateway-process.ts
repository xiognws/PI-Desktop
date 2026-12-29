/**
 * Process wiring for in-app gateways.
 *
 * The supervisor in `./in-app-providers.ts` never touches Electron: it takes a
 * `startGateway` function, so its behaviour can be exercised without spawning
 * anything. This module is the real implementation — an Electron
 * `utilityProcess`, falling back to `child_process.fork` when the running
 * Electron version has no `utilityProcess` — plus the loopback key the gateway
 * is started with.
 */
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StartGateway, StartGatewayInput, SupervisorLogger } from "./in-app-providers.ts";
import type { InAppCredentialStatus, InAppProvider } from "./types.ts";
import {
  resolveWorkBuddyElectronBinary,
  resolveWorkBuddyElectronBinaryDetailed,
  WORKBUDDY_ELECTRON_BIN_ENV,
} from "./workbuddy/binary.ts";
import { WORKBUDDY_PRODUCT } from "./workbuddy/index.ts";
import { ICHANGAN_DEBUG_PORT, ICHANGAN_PRODUCT, resolveIchanganExe } from "./ichangan/index.ts";

/** The directory shared with the standalone `community.workbuddy-connect` plugin. */
export function legacyProviderDataDir(): string {
  return join(homedir(), ".pi-workbuddy-connect");
}

/** Subdirectory of {@link legacyProviderDataDir} that only this app writes. */
const IN_APP_DATA_SUBDIR = "in-app";

/**
 * Where the bridge keeps its own state (local API key, saved catalog).
 *
 * `home.cjs` in the vendored gateway resolves the same directory from the same
 * variable, so the key written here is the key the gateway requires.
 *
 * The path is deliberately *below* the plugin's directory rather than beside it.
 * Both bridges write a rotating WorkBuddy credential, and a refresh token is
 * single-use: whichever writer loses that race is signed out with no way back
 * except a fresh login. A directory of our own is the only thing that makes the
 * two writers unable to reach each other's token file. The port was split for
 * the same reason (see `WORKBUDDY_GATEWAY_PORT`), and this is the other half.
 *
 * A path is accepted as an override only when it is absolute. The gateway is
 * spawned as a child process, so a relative `PI_WORKBUDDY_HOME` would resolve
 * against a different working directory on the two sides of the handshake.
 */
export function inAppProviderDataDir(): string {
  const override = process.env.PI_WORKBUDDY_HOME;
  if (override && override.trim() !== "" && isAbsolutePath(override.trim())) return override.trim();
  return join(legacyProviderDataDir(), IN_APP_DATA_SUBDIR);
}

function isAbsolutePath(path: string): boolean {
  return /^([A-Za-z]:[\\/]|[\\/]{1,2})/.test(path);
}

/**
 * What a first run carries over from the shared directory.
 *
 * These are the three files the plugin and the old build kept there: the loopback
 * key the provider row is already saved with, and the two per-variant credentials
 * with the catalogs beside them. Everything else in that directory belongs to the
 * plugin and is left where it is.
 */
const LEGACY_STATE_FILES = [
  "local-api-key",
  ".workbuddy-auth.json",
  ".workbuddy-catalog.json",
  ".workbuddy-ai-auth.json",
  ".workbuddy-ai-catalog.json",
] as const;

async function fileSize(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Copy the state a previous build (and the plugin) kept in the shared directory
 * into this app's own directory, once.
 *
 * Copy, never move: the plugin still reads its own copy, and destroying it here
 * would sign the user out of an installation that was not part of this change.
 * The carried-over loopback key matters most — the provider row already holds it
 * as its secret, so generating a new one would 401 every saved provider entry.
 *
 * A file lands only when the destination is missing or empty, so a run whose
 * gateway is already flowing is never overwritten, and a torn copy is retried on
 * the next start instead of being accepted. Failure is reported, not thrown: a
 * missing carry-over costs one sign-in, while a failed start costs the product.
 */
export async function migrateLegacyProviderState(
  log: SupervisorLogger,
  dataDir: string = inAppProviderDataDir(),
  legacyDir: string = legacyProviderDataDir(),
): Promise<string[]> {
  if (dataDir === legacyDir) return [];
  const carried: string[] = [];
  try {
    await mkdir(dataDir, { recursive: true });
    for (const name of LEGACY_STATE_FILES) {
      const from = join(legacyDir, name);
      const to = join(dataDir, name);
      const size = await fileSize(from);
      if (size === undefined || size === 0) continue;
      const present = await fileSize(to);
      if (present !== undefined && present > 0) continue;
      await copyFile(from, to);
      carried.push(name);
    }
  } catch (error) {
    log("warn", "workbuddy: could not carry saved state into the app directory", {
      from: legacyDir,
      to: dataDir,
      error: error instanceof Error ? error.message : String(error),
    });
    return carried;
  }
  if (carried.length > 0) {
    // Said once, so a later "why am I still signed in" or "why did I have to sign
    // in" has an answer in the log instead of looking like a state change.
    log("info", "workbuddy: carried saved state into the app directory", {
      from: legacyDir,
      to: dataDir,
      files: carried,
    });
  }
  return carried;
}

/**
 * Read the local API key, generating one on first use.
 *
 * The gateway refuses a key shorter than 32 characters, and rotating this file
 * would lock the stored provider secret out, so it is written once and reused.
 */
export async function readOrCreateApiKey(
  provider: InAppProvider,
  dataDir: string = inAppProviderDataDir(),
): Promise<string> {
  const path = join(dataDir, "local-api-key");
  try {
    const stored = (await readFile(path, "utf8")).trim();
    if (stored.length >= 32) return stored;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(32).toString("hex");
  await mkdir(dataDir, { recursive: true });
  await writeFile(path, `${key}\n`, { mode: 0o600 });
  return key;
}

type GatewayMessage = { type?: unknown; message?: unknown; port?: unknown };

/**
 * What the supervisor sends down to a gateway child. A type alias, not an
 * interface: `child.send` takes Node's `Serializable`, and only an alias carries
 * the implicit index signature that makes this assignable to it.
 */
type GatewayOutbound = { type: string; port?: number; key?: string };

/** What the starter needs from either process flavour. */
type GatewayChild = {
  post(message: GatewayOutbound): void;
  kill(): void;
  onMessage(handler: (message: GatewayMessage) => void): void;
  onExit(handler: (code: number | null) => void): void;
};

type PipedChild = {
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
};

function watchOutput(child: PipedChild, log: SupervisorLogger): void {
  child.stdout?.on("data", (chunk: unknown) => log("info", String(chunk).trimEnd()));
  child.stderr?.on("data", (chunk: unknown) => log("warn", String(chunk).trimEnd()));
}

/**
 * The environment a gateway child inherits.
 *
 * WorkBuddy is the one in-app product whose gateway has to run a local app to
 * read its own credentials, and it cannot find an install that the vendor
 * placed outside `%LOCALAPPDATA%\Programs\WorkBuddy`. Resolving the binary here
 * keeps that repair outside the vendored bridge and out of the user's
 * environment.
 *
 * A miss is logged once, with how far the search got, because "we looked
 * everywhere and found no payload" and "we had nowhere to look" send the user
 * to different answers — an install path versus a reinstall.
 */
export async function gatewayEnvironment(
  provider: InAppProvider,
  log: SupervisorLogger,
  resolveBinary: typeof resolveWorkBuddyElectronBinary = resolveWorkBuddyElectronBinary,
): Promise<{ env: NodeJS.ProcessEnv; credential?: InAppCredentialStatus }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // iChangan 的登录令牌只存在于客户端内存里，读它必须走 CDP：端口是上层与网关
  // 之间唯一的约定，所以在这里注入，而不是让网关自己猜默认值。
  if (provider.product === ICHANGAN_PRODUCT) {
    env.PI_ICHANGAN_DEBUG_PORT = String(ICHANGAN_DEBUG_PORT);
    const exe = resolveIchanganExe(env);
    if (exe === undefined) {
      log("warn", "ichangan: client app not found; login state cannot be read", {
        expected: "PI_ICHANGAN_EXE",
      });
      return { env, credential: { desktopApp: "missing", searched: "complete" } };
    }
    return { env, credential: { desktopApp: "found", path: exe } };
  }
  if (provider.product !== WORKBUDDY_PRODUCT) return { env };
  if ((env[WORKBUDDY_ELECTRON_BIN_ENV] ?? "").trim() !== "") return { env };
  // An injected resolver answers with a path only, so a miss through one has no
  // search to describe; the real resolver says whether a miss meant "nothing
  // was looked at" or "everything was looked at and held no payload".
  const resolution =
    resolveBinary === resolveWorkBuddyElectronBinary
      ? await resolveWorkBuddyElectronBinaryDetailed({ env })
      : ((binary: string | undefined) => ({ binary, searched: "complete" as const }))(
          await resolveBinary({ env }),
        );
  const binary = resolution.binary;
  if (binary === undefined) {
    // Not fatal: the gateway still starts and serves the catalog; only reading
    // the stored credential needs the app. Say so once, so a later 401 has a
    // cause in the log instead of looking like an expired login — and say how
    // far the search got, so "installed where we do not look" is separable from
    // "not installed" without asking the user for their install path.
    log("warn", "workbuddy: desktop app not found; credential decryption will fail", {
      expected: WORKBUDDY_ELECTRON_BIN_ENV,
      searched: resolution.searched,
    });
    return { env, credential: { desktopApp: "missing", searched: resolution.searched } };
  }
  env[WORKBUDDY_ELECTRON_BIN_ENV] = binary;
  log("info", "workbuddy: desktop app resolved for credential decryption", { path: binary });
  return { env, credential: { desktopApp: "found", path: binary } };
}

/**
 * Optional signed interpreter for the in-app gateway.
 *
 * By default the gateway runs as an Electron utility process — which on
 * Windows shows up as a second copy of the app's own executable. Behaviour-
 * based endpoint protection scores that shape. Setting PI_IN_APP_NODE_EXE to
 * an absolute path of a signed node.exe puts a signed interpreter on the chain
 * instead. The gateway shim already speaks both transports (parentPort and
 * process.send), so fork with execPath needs no change inside the vendored
 * code. Anything else (relative path, missing file) falls back to the default.
 */
export function resolveGatewayNodeExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidate = env.PI_IN_APP_NODE_EXE?.trim();
  if (!candidate || !isAbsolutePath(candidate)) return undefined;
  return existsSync(candidate) ? candidate : undefined;
}

async function spawnUtilityProcess(
  entry: string,
  provider: InAppProvider,
  log: SupervisorLogger,
  env: NodeJS.ProcessEnv,
): Promise<GatewayChild | null> {
  const nodeExecutable = resolveGatewayNodeExecutable(env);
  if (nodeExecutable) {
    // child_process.fork with an explicit execPath keeps the process-isolated
    // gateway (a hung upstream adapter still cannot take down Main) while
    // replacing the second app exe on the process chain with a signed node.
    const child = fork(entry, [], { execPath: nodeExecutable, stdio: "pipe", env });
    watchOutput(child, log);
    return {
      post: (message) => {
        child.send(message);
      },
      kill: () => child.kill(),
      onMessage: (handler) => {
        child.on("message", (message: unknown) => handler({ ...(message as GatewayMessage) }));
      },
      onExit: (handler) => {
        child.on("exit", (code: number | null) => handler(code));
      },
    };
  }
  const electron = await import("electron").catch(() => undefined);
  const utilityProcess = electron?.utilityProcess;
  if (!utilityProcess) return null;
  const child = utilityProcess.fork(entry, [], {
    serviceName: `pi-in-app-${provider.id.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    stdio: "pipe",
    env,
  });
  watchOutput(child, log);
  return {
    post: (message) => child.postMessage(message),
    kill: () => child.kill(),
    onMessage: (handler) => {
      child.on("message", (message: unknown) => handler({ ...(message as GatewayMessage) }));
    },
    onExit: (handler) => {
      child.on("exit", (code: number) => handler(code));
    },
  };
}

function spawnForkedChild(
  entry: string,
  log: SupervisorLogger,
  env: NodeJS.ProcessEnv,
): GatewayChild {
  const child = fork(entry, [], { stdio: "pipe", env });
  watchOutput(child, log);
  return {
    post: (message) => {
      child.send(message);
    },
    kill: () => child.kill(),
    onMessage: (handler) => {
      child.on("message", (message: unknown) => handler({ ...(message as GatewayMessage) }));
    },
    onExit: (handler) => {
      child.on("exit", (code: number | null) => handler(code));
    },
  };
}

/**
 * Start one gateway and resolve once it reports `ready`.
 *
 * A gateway that never reports back rejects, so the supervisor's health probe
 * and this handshake are two independent guards against a silently dead
 * process.
 */
export function createGatewayStarter(options: {
  /** A fixed entry, or a resolver when this build ships more than one provider. */
  entry: string | ((provider: InAppProvider) => string);
  log: SupervisorLogger;
  readyTimeoutMs?: number;
}): StartGateway {
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
  return async (input: StartGatewayInput) => {
    // `credential` is what startup learned about where the gateway gets its login:
    // a gateway with none answers 401 to everything, and this is the only place
    // that can tell "no client installed" from "installed but signed out".
    const { env, credential } = await gatewayEnvironment(input.provider, options.log);
    // Only WorkBuddy has legacy state to migrate; a second provider would
    // otherwise copy WorkBuddy's files on every start for no reason.
    if (input.provider.product === WORKBUDDY_PRODUCT) {
      await migrateLegacyProviderState(options.log);
    }
    const entry =
      typeof options.entry === "function" ? options.entry(input.provider) : options.entry;
    const child =
      (await spawnUtilityProcess(entry, input.provider, options.log, env)) ??
      spawnForkedChild(entry, options.log, env);
    // Record the process exit before the handshake, so a gateway that dies right
    // after `ready` is still reported to whoever arms a restart on it.
    let exitCode: number | null | undefined;
    const exitHandlers: Array<() => void> = [];
    child.onExit((code) => {
      exitCode = code;
      for (const handler of exitHandlers.splice(0)) handler();
    });
    // The port the gateway actually bound, which is not the port it was asked for
    // when that one was taken and `0` let the system choose. The supervisor
    // publishes this one, so it must come from the gateway and not from the
    // request.
    let boundPort: number | undefined;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("in-app gateway did not report ready"));
      }, readyTimeoutMs);
      child.onMessage((message) => {
        if (message.type === "ready") {
          if (typeof message.port === "number" && message.port > 0) boundPort = message.port;
          clearTimeout(timer);
          resolve();
        } else if (message.type === "error") {
          clearTimeout(timer);
          reject(new Error(String(message.message ?? "in-app gateway failed to start")));
        }
      });
      child.onExit((code) => {
        clearTimeout(timer);
        reject(new Error(`in-app gateway exited during start (${String(code)})`));
      });
      child.post({ type: "start", port: input.port, key: input.apiKey });
    });
    return {
      port: boundPort ?? input.port,
      ...(credential === undefined ? {} : { credential }),
      handle: {
        stop: async () => {
          try {
            child.post({ type: "stop" });
          } catch {
            // Already gone.
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
          try {
            child.kill();
          } catch {
            // Already exited.
          }
        },
        onExit: (handler) => {
          // An exit that already happened cannot be observed by a later listener.
          if (exitCode !== undefined) {
            handler();
            return;
          }
          exitHandlers.push(handler);
        },
      },
    };
  };
}
