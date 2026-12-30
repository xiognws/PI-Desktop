import { existsSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import {
  HostProcess as RuntimeHostProcess,
  type DiagnosedHostFailure,
  type StderrHandler,
} from "@pi-desktop/host-runtime";
import { ErrorCodes } from "@pi-desktop/shared";
import {
  GlibcUnsupportedError,
  glibcMissingSymbol,
} from "./linux-glibc";
import { DbSchemaTooNewError, parseSchemaTooNew } from "./host-boot-diagnostics";
import { redactValue } from "./logger";
import { resolveBundledGit } from "./bundled-git";
import { getModuleDirectory } from "./module-path";
import { resolveHostBinary } from "./host-binary";

import { ensureStableBuiltinPluginsDir } from "./builtin-plugins";
export { resolveHostBinary };

export type {
  HostNotificationHandler,
  ProcessExitHandler,
  StderrHandler,
} from "@pi-desktop/host-runtime";

/**
 * Directory holding the plugins this build ships, or null when it ships none.
 *
 * Mirrors `resolveBuiltinSkillPath`: electron-builder copies
 * `resources/plugins` to `<resources>/plugins`, and a source checkout reaches
 * the same tree relatively.
 */
export function resolveBuiltinPluginsDir(): string | null {
  const candidates = [
    join(process.resourcesPath || "", "plugins"),
    join(getModuleDirectory(import.meta.url), "../../resources/plugins"),
    join(getModuleDirectory(import.meta.url), "../../../resources/plugins"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Name the two boot refusals the desktop phrases for the user (D380): a data
 * directory newer than this build, and a glibc below the packaged floor. The
 * schema refusal is checked first because its stderr line is the more specific
 * one; anything else stays the generic `HOST_UNAVAILABLE` transport error.
 */
export function diagnoseHostFailure({
  lastStderr,
  message,
}: {
  lastStderr: string;
  message: string;
}): DiagnosedHostFailure | null {
  const schema = parseSchemaTooNew(lastStderr) ?? parseSchemaTooNew(message);
  if (schema) {
    return Object.assign(new DbSchemaTooNewError(schema), {
      errorCode: ErrorCodes.HOST_UNAVAILABLE,
    });
  }
  if (glibcMissingSymbol(lastStderr) || glibcMissingSymbol(message)) {
    return Object.assign(new GlibcUnsupportedError(), {
      errorCode: ErrorCodes.HOST_UNAVAILABLE,
    });
  }
  return null;
}

function fallbackStderrLogger(text: string): void {
  console.error(
    `[host/runtime] ${JSON.stringify({
      ts: new Date().toISOString(),
      level: "info",
      channel: "host",
      category: "runtime",
      event: "child.process.stderr",
      message: "child process stderr",
      data: { output: redactValue(text.trimEnd()) },
    })}`,
  );
}

/**
 * The self-contained bash bundled with the app (ADR 0458). In a packaged
 * build electron-builder copies `resources/minigit/usr/bin/bash.exe` to
 * `<resources>/minigit/usr/bin/bash.exe`; a source checkout keeps it under
 * `resources/minigit`. A build without the bundle exports nothing and the host
 * falls back to a system Git Bash, as before.
 *
 * Git comes from the same tree but is resolved in `bundled-git.ts`, because the
 * main-process clone path and the file-manager plugin need that answer too.
 */
function resolveBundledBash(): string | null {
  const name = process.platform === "win32" ? "bash.exe" : "bash";
  const rel = join("minigit", "usr", "bin", name);
  const moduleDir = getModuleDirectory(import.meta.url);
  const candidates = [
    join(process.resourcesPath || "", rel),
    join(moduleDir, "../../resources", rel),
    join(moduleDir, "../../../resources", rel),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * The desktop's host-core child: the shared stdio transport from
 * `@pi-desktop/host-runtime` plus the two things only Electron knows — where
 * this build keeps the binary and its bundled plugins, and how to name the
 * boot refusals the renderer phrases.
 */
export class HostProcess extends RuntimeHostProcess {
  constructor(dataDir: string, onStderr?: StderrHandler) {
    const builtinPlugins = ensureStableBuiltinPluginsDir({
      source: resolveBuiltinPluginsDir(),
      dataDir,
      version: app.getVersion(),
      // A mirror is an optimization for stable paths, never a launch
      // requirement: the shipped directory still works for this process.
      onWarn: (message, error) => {
        console.warn(message, error);
      },
    }).dir;
    const bundledBash = resolveBundledBash();
    const bundledGit = resolveBundledGit();
    super({
      binaryPath: resolveHostBinary(),
      dataDir,
      // Only Electron knows whether this build runs from `resources/` or a
      // source checkout, so it resolves the bundled-plugin directory and
      // host-core simply reconciles its registry against it (ADR 0105).
      env: {
        PI_DESKTOP_ELECTRON_PID: String(process.pid),
        ...(builtinPlugins ? { PI_DESKTOP_BUILTIN_PLUGINS_DIR: builtinPlugins } : {}),
        // The app's own bash. Absent only when the build has no minigit
        // bundle: the host then falls back to a system Git Bash.
        ...(bundledBash ? { PI_DESKTOP_BUNDLED_BASH: bundledBash } : {}),
        // The same MinGit tree also carries git and its exec-path helpers, so
        // git calls (worktrees, the file manager) prefer it and only fall back
        // to a system git when this build shipped no bundle.
        ...(bundledGit ? { PI_DESKTOP_BUNDLED_GIT: bundledGit } : {}),
      },
      onStderr: onStderr ?? fallbackStderrLogger,
      diagnoseFailure: diagnoseHostFailure,
    });
  }
}
