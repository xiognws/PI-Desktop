import { join } from "node:path";
import { ErrorCodes, IPC, type AgentEventEnvelope, type PlanExecutionFinishStatus, type Risk } from "@pi-workspace/shared";
import { assertLinuxGlibcSupported } from "../linux-glibc";
import { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { PluginRuntime } from "../plugin-runtime";
import type { UserMcpRuntime } from "../user-mcp";
import type { RuntimeState } from "./context";
import type { FinishTurn } from "./plans";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { createRemoteWorkspaceToolRelay, type RemoteWorkspaceToolRequest } from "../remote/remote-workspace-tools";
import { reapplyWindowCorners } from "../window-native-corners.ts";
import {
  LIBRARY_DROP_DIR,
  USER_SITE_DIR,
  installDroppedLibraries,
  resolvePythonRuntime,
  setPreferredPythonPath,
} from "../python-runtime.ts";
import { readPythonInterpreterPreference } from "../python-preferences.ts";
import { writeCrashForensicsReport } from "../crash-forensics.js";

/**
 * How long boot may wait for the machine's proxy route.
 *
 * Longer than a DIRECT answer takes and far shorter than a PAC/WPAD probe can:
 * the relay is a convenience for the children host-core spawns, while a late
 * window is the thing the user sees.
 */
const SYSTEM_PROXY_BOOT_PROBE_MS = 400;

export type HostRuntimeDependencies = {
  runtimeState: RuntimeState;
  dataDir: string;
  logger: Logger;
  persistenceOutbox: PersistenceOutbox;
  activeToolCalls: Map<string, any>;
  activeToolCallKey: (sessionId: string, toolCallId: string) => string;
  sessionProjects: Map<string, string | null>;
  plugins: PluginRuntime;
  userMcp: UserMcpRuntime;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  sendToRenderer: (channel: string, payload: unknown) => void;
  /** Settles the session mode of a run that closed; true when it changed. */
  settleModeReturn: (sessionId: string, run: { id: string; state: string }) => Promise<boolean>;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  togglePluginLauncher: () => Promise<void>;
  finishTurn: FinishTurn;
  finishApprovedExecution: (
    executionId: string,
    status: PlanExecutionFinishStatus,
    errorCode?: string,
  ) => Promise<void>;
  /**
   * Last synchronous gate before a plugin side effect. A turn that was cancelled
   * or started finalizing while this handler awaited the session read must not
   * dispatch.
   */
  isTurnDispatchable: (sessionId: string, turnId: string | null | undefined) => boolean;
  /** Identity of the turn a host crash interrupted, captured before teardown. */
  activeTurns: Map<string, string>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  importLegacyScheduled: () => Promise<unknown>;
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  /**
   * The task registry changed. The payload carries a version, not the rows, so the
   * listener re-reads the list to find out which command ended.
   */
  onBackgroundTasksChanged?: (host: HostProcess) => void;
  /**
   * A workflow step boundary (ADR 0438). The host reports every step as it settles;
   * a failure is the supervisor's own reason to act, the rest are progress.
   */
  onWorkflowStep?: (fact: {
    workflowId: string;
    sessionId?: string;
    stepId: string;
    state: string;
    error?: string;
    durationMs?: number;
  }) => void;
  isQuitting: () => boolean;
  ensureSystemProxyRelay: (options?: {
    force?: boolean;
    /** How long boot may wait for the route; 0 waits forever. */
    timeoutMs?: number;
    /** Applied when a late answer turns out to need the relay. */
    onLate?: (relayUrl: string) => void;
  }) => Promise<string>;
};

export function createHostRuntime({
  runtimeState,
  dataDir,
  logger,
  persistenceOutbox,
  activeToolCalls,
  activeToolCallKey,
  sessionProjects,
  plugins,
  userMcp,
  pluginActiveInProject,
  sendToRenderer,
  settleModeReturn,
  emitAgentEvent,
  togglePluginLauncher,
  finishTurn,
  isTurnDispatchable,
  finishApprovedExecution,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  importLegacyScheduled,
  onBackgroundTasksChanged,
  onWorkflowStep,
  superviseRestart,
  isQuitting,
  ensureSystemProxyRelay,
}: HostRuntimeDependencies): {
  wireHost: (host: HostProcess) => void;
  startHost: () => Promise<void>;
} {
  const wireHost = (h: HostProcess) => {
  const remoteTools = createRemoteWorkspaceToolRelay(h, {
    getBoot: getActiveRemoteHostsBoot,
    isCurrent: () => runtimeState.host === h,
    isTurnDispatchable: (sessionId, turnId) => isTurnDispatchable(sessionId, turnId),
    log: (message, error) => logger.app("diagnostics", "warn", message, { data: String(error) }),
  });

  h.onNotification((method, params) => {
    // Notifications from a previous host generation must never reach the
    // current plugin/renderer bridge after a restart.
    if (runtimeState.host !== h) return;
    if (method === "tools.remoteExecute") {
      void remoteTools.execute(params as RemoteWorkspaceToolRequest);
      return;
    }
    if (method === "tools.remoteAbort") {
      remoteTools.cancel(params as { sessionId: string; toolCallId: string });
      return;
    }
    // An install reports itself, so the dialog that shows it can follow the
    // phases, the mirror being tried and the bytes that have arrived. Nothing
    // here decides anything: the request's own answer is still the outcome.
    if (method === "plugin.installProgress") {
      sendToRenderer(IPC.event.pluginInstallProgress, params);
      return;
    }
    if (method === "backgroundTasks.changed") {
      // Fan-out only: the renderer re-lists on the event and renders the
      // running-tasks bar above the composer. No main-process decisions.
      sendToRenderer(IPC.event.backgroundTasksChanged, params);
      // The supervisor is the one listener that does decide something with it: a
      // command that ended is the app's own event about work in progress.
      onBackgroundTasksChanged?.(h);
      return;
    }
    if (method === "workflows.step") {
      const step = params as {
        workflowId?: unknown;
        sessionId?: unknown;
        stepId?: unknown;
        state?: unknown;
        error?: unknown;
        durationMs?: unknown;
      };
      if (typeof step.workflowId === "string" && typeof step.stepId === "string") {
        onWorkflowStep?.({
          workflowId: step.workflowId,
          sessionId: typeof step.sessionId === "string" ? step.sessionId : undefined,
          stepId: step.stepId,
          state: typeof step.state === "string" ? step.state : "unknown",
          error: typeof step.error === "string" ? step.error : undefined,
          ...(typeof step.durationMs === "number" ? { durationMs: step.durationMs } : {}),
        });
      }
      return;
    }
    if (method === "permissions.request") {
      const permission = params as {
        requestId: string;
        sessionId: string;
        toolCallId: string;
        toolName: string;
        argsPreview: string;
        risk: Risk;
        reason: string;
      };
      // A delegate's call is already in `activeToolCalls` by the time the host
      // asks: the sidecar forwards `tool_start` before it executes the tool.
      // Without this the dialog would attribute a delegate's write to the main
      // agent, which is the one thing the user must not be confused about.
      const asking = activeToolCalls.get(
        activeToolCallKey(
          permission.sessionId,
          permission.toolCallId,
        ),
      );
      logger.app("permission", "info", "permission requested", {
        requestId: permission.requestId,
        sessionId: permission.sessionId,
        turnId: asking?.turnId,
        toolCallId: permission.toolCallId,
        parentToolCallId: asking?.parentToolCallId,
        agentName: asking?.agentName,
        data: {
          toolName: permission.toolName,
          risk: permission.risk,
          reason: permission.reason,
        },
      });
      const envelope: AgentEventEnvelope = {
        sessionId: permission.sessionId,
        ts: Date.now(),
        event: {
          type: "tool_permission_request",
          request: {
            requestId: permission.requestId,
            sessionId: permission.sessionId,
            toolCallId: permission.toolCallId,
            toolName: permission.toolName,
            argsPreview: permission.argsPreview,
            risk: permission.risk,
            reason: permission.reason,
            ...(asking?.agentName ? { agentName: asking.agentName } : {}),
            ...(asking?.parentToolCallId
              ? { parentToolCallId: asking.parentToolCallId }
              : {}),
            ...(asking?.nestedParentToolCallId
              ? { nestedParentToolCallId: asking.nestedParentToolCallId }
              : {}),
          },
        },
      };
      emitAgentEvent(envelope);
    } else if (method === "plugins.execute") {
      void (async () => {
        const q = params as {
          executionId: string;
          sessionId?: string;
          /**
           * Runtime turn identity of the tool call, forwarded unchanged from the
           * host so a plugin receives the same identity `session:turnEnded`
           * carries. Absent for callers that predate turn tracking.
           */
          turnId?: string;
          toolCallId?: string;
          toolName: string;
          args: unknown;
          mode?: string;
        };
        const projectPath = q.sessionId
          ? (sessionProjects.get(q.sessionId) ?? null)
          : null;
        const tool = plugins.getTools().find((t) => t.fullName === q.toolName);
        let payload: Record<string, unknown>;
        if (q.toolName.startsWith("mcp_")) {
          try {
            const result = await userMcp.callTool(q.toolName, q.args, projectPath, q.sessionId);
            payload = { executionId: q.executionId, ok: true, content: result ?? null };
          } catch (e) {
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode:
                (e as { code?: string; errorCode?: string })?.code === "TOOL_ABORTED"
                  ? "TOOL_ABORTED"
                  : (e as { errorCode?: string })?.errorCode ?? "TOOL_FAILED",
              content: { error: e instanceof Error ? e.message : String(e) },
            };
          }
        } else if (!tool) {
          payload = {
            executionId: q.executionId,
            ok: false,
            errorCode: "TOOL_NOT_FOUND",
            content: { error: `plugin tool not loaded: ${q.toolName}` },
          };
        } else if (!pluginActiveInProject(tool.pluginId, projectPath)) {
          // The catalog already hid it, but a session assembled before the
          // scope changed can still ask.
          payload = {
            executionId: q.executionId,
            ok: false,
            errorCode: "TOOL_NOT_FOUND",
            content: {
              error: `plugin tool ${q.toolName} is not enabled for this project`,
            },
          };
        } else {
          try {
            let modelKey: string | undefined;
            let thinkingLevel: string | undefined;
            // Host-core sends the session mode; fall back to a session.get
            // call when it is missing (legacy callers). The plugin-runtime
            // uses the mode to enforce plan-safe action restrictions
            // (ADR 0211).
            let sessionMode: "agent" | "plan" | "goal" | "debug" | undefined;
            const normalizedMode = typeof q.mode === "string" ? q.mode : undefined;
            if (
              normalizedMode === "agent" ||
              normalizedMode === "plan" ||
              normalizedMode === "goal" ||
              // Debug mode runs at agent permission (ADR 0424); mapping it to
              // plan here would silently withhold plugin tools from it.
              normalizedMode === "debug"
            ) {
              sessionMode = normalizedMode;
            } else if (normalizedMode) {
              // A user-defined mode id: host-core reports its tool policy as
              // "agent" or "plan"; anything else stays restricted, never open.
              sessionMode = "plan";
            }
            // The executor identity is read whenever a session is named, not
            // only when the mode is missing. The runtime always stamps `mode`
            // (packages/agent-runtime/src/runtime.ts:4060), so gating this read
            // on an absent mode meant `modelKey` was never populated in
            // practice: every plugin that needs the session model (agent.complete
            // requires `providerId/modelId`) got undefined. Keeping the mode
            // short-circuit above only avoids a second source of truth for it.
            if (q.sessionId && runtimeState.host) {
              try {
                const detail = await runtimeState.host.call<{
                  session?: {
                    mode?: string;
                    providerId?: string;
                    modelId?: string;
                    thinkingLevel?: string;
                  };
                }>("session.get", { id: q.sessionId, messageLimit: 1 });
                const session = detail?.session;
                if (
                  !sessionMode &&
                  (session?.mode === "agent" ||
                    session?.mode === "plan" ||
                    session?.mode === "goal" ||
                    session?.mode === "debug")
                ) {
                  sessionMode = session.mode;
                } else if (typeof session?.mode === "string" && session.mode) {
                  sessionMode = "plan";
                }
                if (session?.providerId && session?.modelId) {
                  modelKey = `${session.providerId}/${session.modelId}`;
                }
                thinkingLevel = session?.thinkingLevel;
              } catch {
                // Executor identity is best-effort; the tool can still run.
              }
            }
            // Last synchronous gate before dispatch: a turn that was cancelled or
            // began finalizing while the session read above was awaited must not
            // start a plugin side effect. No await may sit between this check and
            // the dispatch, and the rejection is answered on the original
            // execution id rather than dropped.
            //
            // The gate is closed rather than best-effort: a payload that names no
            // turn cannot be attributed to one this process knows about, so it is
            // indistinguishable from a call belonging to a turn that already ended
            // (its cancel lock may be gone, its `session:turnEnded` already sent)
            // and any resource it started could never be related to that event.
            // The runtime always stamps both halves of the identity on
            // `tools.execute`, so a call without one is not a supported shape; a
            // standalone caller that ever needs the channel must be distinguished
            // by an explicit origin instead of by an absent identity.
            if (!isTurnDispatchable(q.sessionId ?? "", q.turnId)) {
              payload = {
                executionId: q.executionId,
                ok: false,
                errorCode: "TOOL_TURN_CANCELLED",
                content: {
                  error: `turn ${q.turnId ?? "(none)"} is no longer dispatchable`,
                },
              };
            } else {
              const result = await tool.execute(q.args, {
                sessionId: q.sessionId,
                turnId: q.turnId,
                mode: sessionMode,
                modelKey,
                thinkingLevel,
              });
              payload = {
                executionId: q.executionId,
                ok: true,
                content: result ?? null,
              };
            }
          } catch (e) {
            const code =
              e && typeof e === "object" && "code" in e && typeof e.code === "string"
                ? e.code
                : "TOOL_FAILED";
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode: code === "PERMISSION_DENIED" || code === "TOOL_ABORTED" ? code : "TOOL_FAILED",
              content: { error: e instanceof Error ? e.message : String(e) },
            };
          }
        }
        logger.app("plugin", "info", "plugin tool executed", {
          toolCallId: q.toolCallId,
          pluginId: tool?.pluginId,
          data: { toolName: q.toolName, ok: payload.ok === true },
        });
        try {
          await h.call("plugins.resolveExecution", payload);
        } catch (e) {
          logger.app("plugin", "warn", "plugin execution resolve failed", {
            data: String(e),
          });
        }
        for (const toast of plugins.drainToasts()) {
          sendToRenderer(IPC.event.toast, { message: toast });
        }
      })();
    } else if (
      method === "keyboard.shortcut" &&
      process.platform === "win32" &&
      (params as { binding?: unknown })?.binding === "Alt+Space"
    ) {
      void togglePluginLauncher().catch((error) =>
        logger.app("diagnostics", "error", "Windows global shortcut failed", {
          data: String(error),
        }),
      );
    } else if (method === "plans.changed") {
      sendToRenderer(IPC.event.plansChanged, params);
    } else if (method === "modes.changed") {
      sendToRenderer(IPC.event.modesChanged, params);
      const { sessionId, run } = (params ?? {}) as { sessionId?: unknown; run?: { id?: unknown; state?: unknown } | null };
      if (typeof sessionId === "string" && typeof run?.id === "string" && typeof run.state === "string") {
        void settleModeReturn(sessionId, { id: run.id, state: run.state })
          .then((changed) => {
            // The renderer reads the session list again on a closed run.
            if (changed && runtimeState.host === h) sendToRenderer(IPC.event.modesChanged, params);
          })
          .catch((error: unknown) =>
            logger.app("session", "warn", "mode run return mode was not settled", { sessionId, data: String(error) }),
          );
      }
    } else if (method === "todos.changed") {
      sendToRenderer(IPC.event.todosChanged, params);
    } else if (method === "configSync.changed") {
      sendToRenderer(IPC.event.configSyncChanged, params);
    } else if (method === "configSync.progress") {
      // A sync is one request that answers only when it is over, so these
      // reports are the only thing the page has to show while it runs. The
      // request's own answer is still the outcome.
      sendToRenderer(IPC.event.configSyncProgress, params);
    }
  });
  h.onExit(({ code, signal, intentional }) => {
    remoteTools.dispose();
    if (runtimeState.host !== h) return;
    logger.flushChild("host");
    runtimeState.host = null;
    if (intentional || isQuitting()) return;
    for (const [executionId, sessionId] of claimedExecutionSessions) {
      if (approvedExecutionIdsBySession.get(sessionId) === executionId) {
        // Captured before the teardown awaits: the turn this interrupted is the
        // one running now, and it must not be inferred later.
        const interruptedTurnId = activeTurns.get(sessionId);
        if (interruptedTurnId) {
          void finishTurn(sessionId, "aborted", "PLAN_EXECUTION_INTERRUPTED", {
            turnId: interruptedTurnId,
          }).catch((error: unknown) => {
            // Nothing above can await this: the host is already gone. Log it
            // rather than let the rejection surface as an unhandled one.
            logger.app("runtime", "warn", "turn finalization failed after host exit", {
              sessionId,
              data: String(error),
            });
          });
        }
      }
      void finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
    logger.app("runtime", "error", "host-core exited unexpectedly", {
      code: ErrorCodes.HOST_UNAVAILABLE,
      data: { exitCode: code, signal },
    });
    // The stderr tail already went to the host channel; this file pairs it with
    // the app log's last lines, which is what a dump would have told us.
    writeCrashForensicsReport(
      dataDir,
      { kind: "child-exited", detail: { component: "host", exitCode: code, signal } },
      (level, message, fields) =>
        logger.app("diagnostics", level, message, (fields ?? {}) as Record<string, unknown>),
    );
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "host",
      restarting: true,
    });
    void superviseRestart("host");
  });
  };
  /**
   * Install whatever the user dropped into the library folder.
   *
   * Runs once per launch, off the startup path. The user layer is the same
   * directory `pythonEnv` already puts first on `PYTHONPATH`, so a library that
   * lands here is importable by the next tool call — no restart needed.
   */
  const drainLibraryDropFolder = async (): Promise<void> => {
    const python = resolvePythonRuntime({ dataDir });
    if (python.state !== "present") return;
    const drop = join(dataDir, LIBRARY_DROP_DIR);
    const site = join(dataDir, USER_SITE_DIR);
    try {
      const result = await installDroppedLibraries(python.runtime, drop, site);
      if (result.state === "idle") return;
      if (result.state === "installed") {
        logger.app("runtime", "info", "user Python libraries installed", {
          data: { installed: result.installed, blocked: result.blocked.map((item) => item.file) },
        });
        return;
      }
      if (result.state === "refused") {
        // Expected and actionable: the note beside each refused wheel says what
        // to fetch, and the settings page repeats it.
        logger.app("runtime", "warn", "user Python libraries refused", {
          data: { code: result.code, missing: result.missing.map((item) => item.name) },
        });
      }
    } catch (error) {
      // Never fatal: a library the user dropped is not worth a failed launch.
      logger.app("runtime", "warn", "library drop folder could not be drained", {
        data: String(error),
      });
    }
  };

  const startHost = async (): Promise<void> => {
    assertLinuxGlibcSupported();
    // Chromium answers the route probe from the OS configuration, and a machine
    // with WPAD or a PAC script configured can take seconds to do it (DHCP and
    // DNS probes). host-core — and every screen waiting for its first call — must
    // not sit behind that, so boot waits 400 ms and applies a relay later if the
    // answer says the machine routes.
    const proxyProbeStarted = Date.now();
    const systemProxyRelayUrl = await ensureSystemProxyRelay({
      timeoutMs: SYSTEM_PROXY_BOOT_PROBE_MS,
      onLate: (url) => {
        logger.app("runtime", "info", "system proxy relay started after boot", { data: { url } });
        void runtimeState.host
          ?.call("network.configureSystemProxyRelay", { url })
          .catch((error: unknown) => {
            logger.app("runtime", "warn", "late system proxy relay was not applied", {
              data: String(error),
            });
          });
      },
    });
    logger.app("runtime", "info", "system proxy route probed", {
      data: {
        elapsedMs: Date.now() - proxyProbeStarted,
        relayStarted: systemProxyRelayUrl !== "",
      },
    });
  // The tool environment is built inside `HostProcess`, before host-core answers
  // anything, so the interpreter chosen in settings is read from its mirror here.
  setPreferredPythonPath(readPythonInterpreterPreference(dataDir));
  const h = new HostProcess(dataDir, (text) => logger.child("host", text));
  wireHost(h);
  runtimeState.host = h;
  try {
    await h.handshake();
    // `ensureSystemProxyRelay` answers "" when the machine routes DIRECT, and
    // host-core rejects an empty relay URL - so the call is skipped rather than
    // sent. Nothing to configure is the correct state there: the children simply
    // keep the direct route they already have.
    if (systemProxyRelayUrl) {
      await h.call("network.configureSystemProxyRelay", {
        url: systemProxyRelayUrl,
      });
    }
    logger.app("runtime", "info", "host-core handshake ok", {
      data: { generation: h.generation },
    });
    // Window chrome was created before this host existed; apply what it asked
    // for now that a method call will actually be accepted.
    reapplyWindowCorners();
    void importLegacyScheduled();
    // A user who brought a library on a stick expects it to work the next time
    // they open the app, so the drop folder is drained once per launch. It is
    // deliberately not awaited: a slow or broken wheel must not delay a session.
    void drainLibraryDropFolder();
    // Drain before the renderer can session.get. Assistant/tool rows live in
    // this outbox until host-core appends them; a cold start that raced the
    // flush showed only user prompts (issue #42 / D327). Boot leaves
    // completed checkpoints in place so this drain can land the finished
    // row first; leftovers are then promoted as complete.
    await persistenceOutbox.flush(() => runtimeState.host);
    try {
      await h.call("session.recoverInflightMessages");
    } catch (error) {
      logger.app("persistence", "warn", "in-flight reply recovery after outbox drain failed", {
        data: String(error),
      });
    }
  } catch (error) {
    if (runtimeState.host === h) runtimeState.host = null;
    logger.flushChild("host");
    await h.dispose();
    throw error;
  }
  };
  return { wireHost, startHost };
}
