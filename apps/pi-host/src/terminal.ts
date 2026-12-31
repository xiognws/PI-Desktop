import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";

import { RacpError } from "@pi-desktop/agent-host";
import type { RacpTerminalAccess, TerminalOpenResult } from "@pi-desktop/racp";
import { RACP_DEFAULT_LIMITS } from "@pi-desktop/shared";

/** The subset of `node-pty` this module uses; the package is loaded lazily. */
type Pty = {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
};

type PtyModule = {
  spawn(file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }): Pty;
};

type TerminalSink = { output: (data: string) => void; exit: (code: number | null) => void };

type TerminalRecord = {
  id: string;
  sessionId: string;
  pty: Pty;
  cols: number;
  rows: number;
  ring: Buffer[];
  ringBytes: number;
  sink: TerminalSink | null;
  exited: number | null;
};

/**
 * Load `node-pty` when it is installed beside the bundle. The Host advertises
 * `terminal: false` when it is not, instead of failing at open time.
 */
export function loadPty(): PtyModule | null {
  try {
    const require = createRequire(import.meta.url);
    return require("node-pty") as PtyModule;
  } catch {
    return null;
  }
}

/** A shell plus the arguments a terminal should start it with. */
export type ShellLaunch = { file: string; args: string[] };

/**
 * Resolve the best shell available on this machine.
 *
 * Windows has three plausible shells and no `$SHELL`, so the order is fixed:
 * PowerShell 7 (`pwsh`) → Windows PowerShell → `cmd.exe`. Unix keeps the
 * user's `$SHELL` and falls back to `/bin/sh`.
 *
 * Only the executable is chosen: an embedded panel starts an interactive shell
 * without login flags, which also keeps `pwsh` and `powershell` interchangeable.
 */
export function resolveDefaultShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ShellLaunch {
  if (platform === "win32") {
    // PowerShell 7 is not always on PATH, so check its install roots too.
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const pwsh =
      findOnPath("pwsh", env, platform) ??
      firstExisting([
        join(programFiles, "PowerShell", "7", "pwsh.exe"),
        join(programFiles, "PowerShell", "7-preview", "pwsh.exe"),
      ]);
    if (pwsh) return { file: pwsh, args: [] };

    const systemRoot = env.SystemRoot ?? "C:\\Windows";
    const legacy =
      findOnPath("powershell", env, platform) ??
      firstExisting([
        join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ]);
    if (legacy) return { file: legacy, args: [] };

    const cmd =
      env.ComSpec ??
      firstExisting([join(systemRoot, "System32", "cmd.exe")]) ??
      "cmd.exe";
    return { file: cmd, args: [] };
  }

  const shell = env.SHELL?.trim();
  if (shell) return { file: shell, args: [] };
  return { file: "/bin/sh", args: [] };
}

/**
 * Environment every terminal gets.
 *
 * `TERM` and `COLORTERM` are what make colour output and 24-bit escapes work;
 * `LANG` keeps UTF-8 the default so non-ASCII paths survive a round trip. On
 * Windows the legacy console encoding would otherwise mangle Python output,
 * hence `PYTHONIOENCODING`.
 */
export function buildTerminalEnv(
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: base.LANG ?? "C.UTF-8",
  };
  if (platform === "win32") {
    env.PYTHONIOENCODING = env.PYTHONIOENCODING ?? "utf-8";
  }
  return env;
}

/**
 * Cached default shell. Resolving walks `PATH` and probes install roots, which
 * is cheap but pointless to repeat for every terminal the session opens.
 */
let cachedShell: ShellLaunch | null = null;
export function defaultShell(): ShellLaunch {
  cachedShell ??= resolveDefaultShell();
  return cachedShell;
}

/** First path in `candidates` that exists. */
function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Locate an executable on `PATH`. On Windows the candidate names carry a
 * `PATHEXT` suffix, because `pwsh` only resolves to `pwsh.exe`.
 */
function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) return null;
  const candidates =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
          .map((ext) => `${name}${ext.toLowerCase()}`)
      : [name];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export type TerminalServiceOptions = {
  pty: PtyModule;
  /** The session's working directory: the Host resolves it, never the client. */
  sessionRoot: (sessionId: string) => Promise<string>;
  shell?: string;
  replayRingBytes?: number;
  maxPerSession?: number;
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
};

/**
 * Session terminals on the Host machine (spec §6.2, security §7): a pty with
 * the session root as cwd, a bounded replay ring per terminal, and at most
 * two open terminals per session. Output is delivered to whichever
 * connection is attached; a dropped connection keeps the pty alive and the
 * next attach receives the ring.
 */
export class TerminalService implements RacpTerminalAccess {
  private readonly terminals = new Map<string, TerminalRecord>();
  private readonly ringBytes: number;
  private readonly maxPerSession: number;

  constructor(private readonly options: TerminalServiceOptions) {
    this.ringBytes = options.replayRingBytes ?? RACP_DEFAULT_LIMITS.terminalReplayRingBytes;
    this.maxPerSession = options.maxPerSession ?? RACP_DEFAULT_LIMITS.maxOpenTerminalsPerSession;
  }

  private snapshot(record: TerminalRecord): TerminalOpenResult {
    return { terminalId: record.id, replay: Buffer.concat(record.ring).toString("base64"), cols: record.cols, rows: record.rows };
  }

  async open(sessionId: string, size: { cols: number; rows: number }, sink: TerminalSink): Promise<TerminalOpenResult> {
    const open = [...this.terminals.values()].filter((record) => record.sessionId === sessionId && record.exited === null);
    if (open.length >= this.maxPerSession) {
      throw new RacpError("RATE_LIMITED", "terminal limit reached for this session", { details: { limit: this.maxPerSession } });
    }
    const cwd = await this.options.sessionRoot(sessionId);
    const launch = this.options.shell
      ? { file: this.options.shell, args: [] }
      : defaultShell();
    const pty = this.options.pty.spawn(launch.file, launch.args, {
      name: "xterm-256color",
      cols: size.cols,
      rows: size.rows,
      cwd,
      env: buildTerminalEnv(),
    });
    const record: TerminalRecord = { id: `term_${randomUUID()}`, sessionId, pty, cols: size.cols, rows: size.rows, ring: [], ringBytes: 0, sink, exited: null };
    this.terminals.set(record.id, record);
    pty.onData((data) => {
      const chunk = Buffer.from(data, "utf8");
      record.ring.push(chunk);
      record.ringBytes += chunk.length;
      while (record.ringBytes > this.ringBytes && record.ring.length > 0) {
        const dropped = record.ring.shift()!;
        record.ringBytes -= dropped.length;
      }
      record.sink?.output(Buffer.from(data, "utf8").toString("base64"));
    });
    pty.onExit(({ exitCode }) => {
      record.exited = exitCode;
      record.sink?.exit(exitCode);
      this.terminals.delete(record.id);
      this.options.log("info", "terminal exited", { terminalId: record.id, sessionId, exitCode });
    });
    this.options.log("info", "terminal opened", { terminalId: record.id, sessionId, pid: pty.pid });
    return this.snapshot(record);
  }

  async input(terminalId: string, data: string): Promise<void> {
    this.require(terminalId).pty.write(Buffer.from(data, "base64").toString("utf8"));
  }

  async resize(terminalId: string, cols: number, rows: number): Promise<void> {
    const record = this.require(terminalId);
    record.cols = cols;
    record.rows = rows;
    record.pty.resize(cols, rows);
  }

  async close(terminalId: string): Promise<void> {
    const record = this.terminals.get(terminalId);
    if (!record) return;
    this.terminals.delete(terminalId);
    record.sink = null;
    try {
      record.pty.kill();
    } catch {
      // Already gone.
    }
  }

  async attach(terminalId: string, sink: TerminalSink): Promise<TerminalOpenResult | null> {
    const record = this.terminals.get(terminalId);
    if (!record || record.exited !== null) return null;
    record.sink = sink;
    return this.snapshot(record);
  }

  detach(terminalId: string): void {
    const record = this.terminals.get(terminalId);
    if (record) record.sink = null;
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.terminals.keys()]) await this.close(id);
  }

  private require(terminalId: string): TerminalRecord {
    const record = this.terminals.get(terminalId);
    if (!record || record.exited !== null) throw new RacpError("NOT_FOUND", `terminal ${terminalId} is not open`);
    return record;
  }
}
