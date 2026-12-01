import { app } from "electron";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  APP_NAME,
  APP_VERSION,
  ErrorCodes,
  IPC,
  PROTOCOL_VERSION,
  type ActivationScope,
  type HostStatusEvent,
} from "@pi-workspace/shared";
import { isGlibcUnsupportedError, GLIBC_UNSUPPORTED_STATUS } from "../linux-glibc";
import {
  DB_SCHEMA_TOO_NEW_STATUS,
  detectRuntimeArch,
  schemaTooNewOf,
} from "../host-boot-diagnostics";
import type { Logger } from "../logger";
import {
  capturedPreviousRunMarker,
  readLastExitReason,
  readRunMarker,
  setRunMarkerDirectory,
  writeRunMarker,
  startRunMarkerHeartbeat,
} from "../run-marker.js";
import { countCrashDumpsSince } from "../crash-report.js";
import { missingDumpForensicsWanted, writeCrashForensicsReport } from "../crash-forensics.js";
import { judgePreviousRun, previousRunVerdictLevel } from "../run-verdict.js";
import { isProcessAlive } from "./instance.ts";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import { syncPluginDisplayLocale } from "../plugin-display-locale";
import { RuntimeSupervisor } from "@pi-workspace/host-runtime";

type RestartKind = "host" | "sidecar";

/**
 * One `render-process-gone` listener per process, however many times the runtime
 * lifecycle is rebuilt (a host restart re-enters `bootBackends`).
 */
let forensicsWired = false;
export type RuntimeLifecycleDependencies = {
  runtimeState: RuntimeState;
  dataDir: string;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  startHost: () => Promise<void>;
  startSidecar: () => Promise<void>;
  drainApprovedPlanExecutions: () => Promise<void>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  plugins: PluginRuntime;
  setCurrentWorkspacePath: (path: string | null) => void;
  rememberPluginScopes: (
    list: Array<{ id?: string; scope?: ActivationScope }>,
  ) => void;
  refreshUserMcp: () => Promise<unknown>;
  isQuitting: () => boolean;
  /**
   * App language the plugin rows resolve their labels in. The host holds it,
   * and a fresh host process starts in English, so it is pushed again whenever
   * a host is (re)started.
   */
  getDisplayLocale: () => string;
  /**
   * Run once the sidecar is up (and again after each sidecar restart). Used to
   * (re)configure state that depends on a live sidecar — e.g. the Super Agent
   * router session. Must never throw: a failure here is logged, not fatal.
   */
  afterSidecarReady?: () => void;
};

export function createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar,
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting,
  getDisplayLocale,
  afterSidecarReady,
}: RuntimeLifecycleDependencies): {
  superviseRestart: (kind: RestartKind) => Promise<void>;
  bootHostStatus: (bootError: unknown) => HostStatusEvent;
  runtimeArch: () => ReturnType<typeof detectRuntimeArch>;
  bootBackends: () => Promise<void>;
} {
  let runtimeArchCache: ReturnType<typeof detectRuntimeArch> | null = null;

  /**
   * Fatal boot refusals a restart can never fix (D380): the schema check comes
   * first because its stderr line is the more specific one.
   */
  const fatalStatusFor = (kind: RestartKind, error: unknown): HostStatusEvent | null => {
    const schema = schemaTooNewOf(error);
    if (schema) {
      logger.app("runtime", "error", "local data schema is newer than this build", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: schema,
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: DB_SCHEMA_TOO_NEW_STATUS,
        schema,
      };
    }
    if (isGlibcUnsupportedError(error)) {
      logger.app("runtime", "error", "linux glibc is below the packaged host floor", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: GLIBC_UNSUPPORTED_STATUS,
      };
    }
    return null;
  };

  // The restart policy itself (backoff, window budget, single flight) is the
  // shared supervisor; everything renderer- or plugin-facing stays here.
  const supervisor = new RuntimeSupervisor({
    start: {
      host: async () => {
        await startHost();
        const sidecar = runtimeState.sidecar;
        const host = runtimeState.host;
        if (sidecar && host) sidecar.setHost(host);
        // A fresh host process starts in English, so the app language and
        // the language-dependent rows it draws have to be restored here:
        // nothing else re-applies settings after a crash.
        await syncPluginDisplayLocale(host, getDisplayLocale());
      },
      sidecar: startSidecar,
    },
    afterRestart: () => drainApprovedPlanExecutions(),
    isUnrecoverable: (error) => Boolean(schemaTooNewOf(error)) || isGlibcUnsupportedError(error),
    isShuttingDown: isQuitting,
    onEvent: (event) => {
      const { kind } = event;
      switch (event.phase) {
        case "fatal": {
          if (event.reason === "unrecoverable") {
            const status = fatalStatusFor(kind, event.error);
            if (status) sendToRenderer(IPC.event.hostStatus, status);
            return;
          }
          logger.app(
            "runtime",
            "error",
            kind + " restart limit reached; giving up",
            { code: ErrorCodes.HOST_UNAVAILABLE },
          );
          sendToRenderer(IPC.event.hostStatus, {
            ok: false,
            component: kind,
            fatal: true,
          });
          return;
        }
        case "restarted": {
          logger.app("runtime", "warn", kind + " restarted after crash");
          sendToRenderer(IPC.event.hostStatus, {
            ok: true,
            component: kind,
            restarted: true,
          });
          // The plugin rows were drawn from the dead process: re-read them so a
          // restart is invisible in the Extensions page and the launcher.
          sendToRenderer(IPC.event.pluginChanged, { reason: "hostRestart" });
          return;
        }
        case "restart_failed":
          logger.app("runtime", "error", kind + " restart failed", {
            data: String(event.error),
          });
          return;
        case "restarting":
          return;
      }
    },
  });

  const superviseRestart = (kind: RestartKind): Promise<void> =>
    supervisor.superviseRestart(kind);

  /**
   * Boot outcome pushed once the renderer has mounted. Known unrecoverable
   * failures travel as status tokens the UI can phrase; anything else is the
   * raw error. The architecture check rides along even on success so an Intel
   * build under Rosetta gets a hint instead of silently running slower.
   */
  const bootHostStatus = (bootError: unknown): HostStatusEvent => {
    const status: HostStatusEvent = { ok: !bootError };
    if (bootError) {
      status.component = "host";
      status.fatal = true;
      const schema = schemaTooNewOf(bootError);
      if (schema) {
        status.message = DB_SCHEMA_TOO_NEW_STATUS;
        status.schema = schema;
      } else if (isGlibcUnsupportedError(bootError)) {
        status.message = GLIBC_UNSUPPORTED_STATUS;
      } else {
        status.message = String(bootError);
      }
    }
    const arch = runtimeArch();
    if (arch.mismatch) {
      status.archMismatch = {
        platform: arch.platform,
        processArch: arch.processArch,
        machineArch: arch.machineArch,
      };
    }
    return status;
  };

  const runtimeArch = (): ReturnType<typeof detectRuntimeArch> => {
    if (!runtimeArchCache) {
      runtimeArchCache = detectRuntimeArch();
      if (runtimeArchCache.mismatch) {
        logger.app("lifecycle", "warn", "build is not native to this cpu", {
          data: runtimeArchCache,
        });
      }
    }
    return runtimeArchCache;
  };

  const bootBackends = async (): Promise<void> => {
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    logger.app("lifecycle", "info", "app boot " + APP_NAME + " " + APP_VERSION, {
      data: { protocolVersion: PROTOCOL_VERSION },
    });
    // The previous run leaves a breadcrumb behind unless it quit gracefully.
    // Several traces can explain why it is still there — a deliberate exit, a
    // Crashpad dump, a main-process throw — and reading them one by one leaves
    // the reader correlating timestamps by hand. One verdict record states the
    // outcome (clean / deliberate / crash / killed) and the evidence behind it.
    setRunMarkerDirectory(dataDir);
    // `entry.ts` already wrote this run's breadcrumb, so the file on disk is
    // ours: judging it would report a healthy start as killed. The capture taken
    // before that write holds the previous run; the fallback keeps the plain read
    // for a build whose entry-time directory differs from this one.
    const captured = capturedPreviousRunMarker(dataDir);
    const previousMarker = captured.used ? captured.marker : readRunMarker();
    // Several clients may run over this data directory, and they share one
    // breadcrumb file. A marker whose pid is still alive belongs to a sibling
    // that is working right now; its run has not ended, and judging it as a
    // kill would put a false crash in every report the leader writes.
    const previousRunEnded =
      previousMarker === null ||
      previousMarker.pid === process.pid ||
      !isProcessAlive(previousMarker.pid);
    const endedMarker = previousRunEnded ? previousMarker : null;
    const forensicsLog = (level: "info" | "warn", message: string, fields?: unknown) =>
      logger.app("diagnostics", level, message, (fields ?? {}) as Record<string, unknown>);
    // Renderers die while the app is up all the time — a plugin panel, a browser
    // surface, an out-of-memory tab. `render-process-gone` names the process and
    // the exit code, but on a build with no Crashpad handler there is no dump, so
    // the report is the only artefact that ties the death to what was on screen.
    if (!forensicsWired) {
      forensicsWired = true;
      app.on("render-process-gone", (_event, _contents, details) => {
        if (details.reason === "clean-exit") return;
        writeCrashForensicsReport(
          dataDir,
          {
            kind: "renderer-gone",
            detail: { reason: details.reason, exitCode: details.exitCode },
          },
          forensicsLog,
        );
      });
    }
    try {
      const previousStartedMs = endedMarker
        ? Date.parse(endedMarker.startedAt)
        : Number.NaN;
      // Only dumps written after the previous run began belong to it; an
      // earlier crash's dumps are already accounted for.
      const newCrashDumps = Number.isFinite(previousStartedMs)
        ? countCrashDumpsSince(app.getPath("crashDumps"), previousStartedMs)
        : { main: 0, renderer: 0, gpu: 0, utility: 0 };
      const verdict = judgePreviousRun({
        marker: endedMarker,
        lastExitReason: endedMarker ? readLastExitReason() : null,
        newCrashDumps,
        // The fatal main-process record is already written by the
        // `uncaughtException` / `unhandledRejection` handlers; the marker
        // surviving an error-level app/runtime record is the signal here.
        mainProcessErrorSinceStart: false,
        // Belt and braces: even if a future call site re-reads the marker after
        // writing it, this process can never be its own "previous run".
        selfPid: process.pid,
      });
      logger.app(
        "lifecycle",
        previousRunVerdictLevel(verdict),
        verdict.summary,
        {
          event: "previousRunVerdict",
          data: { outcome: verdict.outcome, evidence: verdict.evidence, ...verdict.detail },
        },
      );
      // The verdict says the run vanished; with no dump on disk nothing says
      // where. This run is the only one that can still add anything — the
      // previous run's log is on disk, and it is the last record of what that
      // process was doing when it stopped writing.
      if (missingDumpForensicsWanted(verdict.outcome, newCrashDumps.main)) {
        writeCrashForensicsReport(
          dataDir,
          {
            kind: "previous-run-vanished",
            detail: {
              outcome: verdict.outcome,
              evidence: verdict.evidence,
              ...verdict.detail,
              newCrashDumps,
            },
          },
          forensicsLog,
        );
      }
    } catch (error) {
      // Diagnostics must never hold up the first window (D602).
      logger.app("lifecycle", "warn", "previous run verdict failed", {
        event: "previousRunVerdictFailed",
        data: String(error),
      });
    }
    writeRunMarker(APP_VERSION);
    // From here the run is alive, and it keeps saying so: without the beat a hard
    // kill is indistinguishable from a boot that never finished.
    startRunMarkerHeartbeat();
    try {
      await startHost();
    } catch (error) {
      if (isQuitting() || !(error instanceof Error) ||
          error.message !== "host RPC timeout: app.handshake") throw error;
      // startHost disposes the timed-out child before rejecting.
      logger.app("runtime", "warn", "retrying host startup after handshake timeout");
      await startHost();
    }
    // Plugin rows are resolved in the host, so the app language is pushed once
    // the process answers. The startup sequence re-applies it with the stored
    // settings; this keeps a host that boots without that write honest.
    await syncPluginDisplayLocale(runtimeState.host, getDisplayLocale());
    try {
      const stored = await runtimeState.host!.call("settings.get");
      await applyNetworkProxyFromAppSettings(stored);
    } catch {
      await applyNetworkProxyFromAppSettings({ mode: "system" });
    }
    await startSidecar();

    // The router session is a sidecar-side object; (re)create it now that the
    // sidecar is live. `configure` is idempotent on the kernel side, and this
    // also runs again after any sidecar restart, so the session is never left
    // dangling. A failure here is logged, not fatal.
    if (afterSidecarReady) {
      try {
        afterSidecarReady();
      } catch (error) {
        logger.app("lifecycle", "warn", "afterSidecarReady hook failed", {
          data: String(error),
        });
      }
    }

    // Keep plugin host services wired to live workspace / app metadata.
    plugins.setServices({
      getWorkspacePath: () => {
        try {
          // Best-effort sync cache; refreshed on demand by callers that await host.
          return (globalThis as any).__piWorkspacePath ?? null;
        } catch {
          return null;
        }
      },
      getAppVersion: () => APP_VERSION,
    });
    try {
      const workspace = await runtimeState.host!.call<{
        workspace: { path?: string } | null;
      }>("workspace.get");
      setCurrentWorkspacePath(workspace.workspace?.path ?? null);
    } catch {
      setCurrentWorkspacePath(null);
    }

    // Restore enabled plugins.
    try {
      const listed = await runtimeState.host!.call<{ plugins: any[] }>("plugins.list");
      rememberPluginScopes(listed.plugins ?? []);
      for (const plugin of listed.plugins ?? []) {
        if (plugin.enabled && plugin.path) {
          try {
            await plugins.loadFromPath(plugin.path, plugin.permissions ?? [], {
              development: plugin.source === "dev",
            });
            // Dev plugins keep hot reload across restarts: the folder was picked
            // once, and the edit loop should not have to pick it again.
            if (plugin.source === "dev") plugins.watchDevPlugin(plugin.id);
            logger.app("plugin", "info", "plugin restored", {
              pluginId: plugin.id,
            });
          } catch (error) {
            logger.app("plugin", "error", "plugin restore failed", {
              pluginId: plugin.id,
              data: String(error),
            });
          }
        }
      }
      // Renderer-side plugin surfaces — the Extensions page and every plugin
      // `renderer` module — re-read the plugin list only when this event
      // arrives, and the window has already fetched the list by now. Without it
      // a restored plugin keeps no renderer UI until something else changes.
      sendToRenderer(IPC.event.pluginChanged, { reason: "restore" });
    } catch (error) {
      logger.app("plugin", "error", "plugin list failed", {
        data: String(error),
      });
    }

    // The user's MCP servers are only registered here; each one connects the
    // first time a session that can see it is assembled.
    await refreshUserMcp();
    await drainApprovedPlanExecutions().catch((error) =>
      logger.app("runtime", "warn", "queued approved plan drain failed", {
        data: String(error),
      }),
    );
  };

  return { superviseRestart, bootHostStatus, runtimeArch, bootBackends };
}
