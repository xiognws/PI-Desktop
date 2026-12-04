import { createLspDefinitionTool, createLspDiagnosticsTool, createLspReferencesTool } from "../lsp/tools.ts";
import {
  IPC,
  type AgentEventEnvelope,
  type TrustedExtensionSpec,
  type UiMessage,
} from "@pi-workspace/shared";
import {
  findSubagentProviderSource,
  modelConfigWithBinding,
  loadInstructionChain,
  subagentProviderLookupError,
  classifySidecarCrash,
  sidecarCrashErrorCode,
} from "@pi-workspace/agent-runtime";
import {
  assertBuiltinSkillEnabled,
  loadBuiltinSkillBody,
} from "../builtin-skills";
import { createImageGenerationTool } from "../services/image-generation-service";
import { registerPluginDevTools } from "../plugin-dev-tools";
import { AstEditStaging, createAstEditApplyTool, createAstEditTool } from "../ast-edit-tool";
import { createAstSearchTool } from "../ast-search-tool";
import { resolveLocalFile } from "../browser-view";
import { catalogModelConfigFor } from "../models-dev-catalog";
import { AgentSidecar } from "../agent-sidecar";
import { adaptKernelEvent } from "../kernel/kernel-adapter.ts";
import { relaxedNetworkPolicyEnabled } from "../endpoint-policy";
import { shellCommandShape, type ShellCommandShape } from "./tool-log-shape";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import { writeCrashForensicsReport } from "../crash-forensics.js";
import type { AgentExtensionBridge } from "../agent-extensions";
import { createExtensionSessionHost } from "../extension-session-host";
import { installPluginAgentTransport } from "../plugin-agent-transport";
import type { BrowserHost } from "../browser-host";
import type { InflightCheckpointer } from "@pi-workspace/host-runtime";
import { summarizeToolResult, type Logger } from "../logger";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import type { FinishTurn } from "./plans";
import { formatSkillToolContent, listSkillResources, type LoadedSkillDocument } from "../skill-document";
import { currentSystemProxyRelayUrl } from "../network-proxy";
import { localModelSpec } from "../local-model-spec";
import { hostUnavailable } from "../ipc/host-unavailable";

export type SidecarRuntimeDependencies = {
  runtimeState: RuntimeState;
  steeringReplies: Set<string>;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  persistAgentEvent: (envelope: AgentEventEnvelope) => UiMessage | undefined;
  activeTurns: Map<string, string>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  inflightCheckpointer: InflightCheckpointer;
  finishTurn: FinishTurn;
  finishApprovedExecution: (...args: any[]) => Promise<void>;
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  /**
   * Terminal identity, shared with the persistence pass. A terminal event for a
   * turn that no longer owns its session must not clear the current turn's state
   * in Agent Host or the renderer.
   */
  isStaleTerminalEvent: (envelope: AgentEventEnvelope) => boolean;
  isQuitting: () => boolean;
  dataDir: string;
  agentExtensions: AgentExtensionBridge;
  vendorOAuth: VendorOAuth;
  listRuntimeProviders: (includeDisabled?: boolean) => Promise<any[]>;
  modelsDevCatalog: ModelsDevCatalog;
  effectiveSubagentModelConfig: (...args: any[]) => any;
  browserHost: BrowserHost;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  loadUserSkillBody: (
    id: string,
    projectPath: string | null,
  ) => Promise<LoadedSkillDocument | null>;
  activeUserSkills: (projectPath: string | undefined) => Promise<any[]>;
  disabledBuiltinSkills: () => Promise<string[]>;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentNetworkProxy: () => any;
  /**
   * `<resources>` root of this install, or `''` in a plain Node process. The
   * router's local model and the llama.cpp runtime both live under it.
   */
  resourcesPath: string;
};

export function createSidecarRuntime({
  runtimeState,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  loadUserSkillBody,
  activeUserSkills,
  disabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  resourcesPath,
}: SidecarRuntimeDependencies): {
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  wireSidecar: (sidecar: AgentSidecar) => void;
  startSidecar: () => Promise<void>;
  /**
   * Run one supervisor decision round.
   *
   * Every call carries the `localModel` spec, which is what lets the kernel route
   * on the bundled model instead of its rules. `localModelSpec` returns
   * `undefined` when this process has no `resources/` root, and the key is then
   * omitted entirely — the kernel reads an absent spec as "no local model" and
   * keeps its rule path, which is the behaviour a dev run had before.
   */
  pumpSuperAgent: (params: Record<string, unknown>) => Promise<unknown>;
  /**
   * Warm the local inference backend once, right after sidecar start, so the
   * first real router decision does not pay the model load cost. Failure is
   * harmless: the kernel reports `ok: false` and keeps its rule fallback.
   */
  warmupSuperAgent: (params: { localModel?: Record<string, unknown> }) => Promise<unknown>;
  /** The supervisor's state for one router session (ADR 0436). */
  snapshotSuperAgent: (params: { sessionId: string }) => Promise<unknown>;
  /** The work items one router session holds, with their derived stage. */
  listSuperAgentItems: (params: { sessionId: string }) => Promise<unknown>;
  /** Run the watchdog's program side once (the app's clock drives it). */
  runSupervisorWatchdog: (params: { sessionId: string }) => Promise<unknown>;
  /** Change the routing policy in place, without replacing the supervisor. */
  setSuperAgentPolicy: (params: { sessionId: string; policy: Record<string, unknown> }) => Promise<unknown>;
  /** Stop one work item: its record stays, its authority goes. */
  stopSuperAgentItem: (params: {
    sessionId: string;
    itemId: string;
    reason?: string;
  }) => Promise<unknown>;
  /**
   * Create (or reconfigure) the long-lived router session. Must be called once
   * before any `superagent.trigger` / `superagent.pump` for the same id,
   * otherwise the kernel refuses the call with a `SuperAgentNotFound` error.
   */
  configureSuperAgent: (sessionId: string, params?: Record<string, unknown>) => Promise<unknown>;
  /**
   * Submit one environment event to the router's queue. Cheap and local; the
   * actual decision happens on the next `superagent.pump`.
   */
  submitSuperAgentTrigger: (trigger: Record<string, unknown>) => Promise<unknown>;
} {
  // The host-owned half of an extension command (spec 16 §8): rename, queue,
  // model binding. One instance for both runtimes — the `extensions.*` bridge
  // below answers the Node sidecar with the same methods a main-run command
  // reaches, so `setModel` cannot mean two things in one app.
  const extensionSessionHost = createExtensionSessionHost({
    // A thin indirection, not a second host client: the process handle is
    // mutable (it restarts), so the port is looked up per call.
    getHost: () => {
      const host = runtimeState.host;
      return host ? { call: (method: string, params?: unknown) => host.call(method, params) } : null;
    },
    getAgentHost: () => runtimeState.agentHostBridge,
    // The kernel sidecar, for the members host-core cannot answer: context
    // usage, the composed prompt, the tool set, abort and compact. Looked up per
    // call for the same reason as the host: the process handle is replaced when
    // it restarts.
    getAgentRuntime: () => {
      const sidecar = runtimeState.sidecar;
      return sidecar
        ? { call: (method: string, params?: unknown) => sidecar.call(method, params) }
        : null;
    },
    isTurnActive: (sessionId) => activeTurns.has(sessionId),
    broadcast: (event, payload) => plugins.broadcastEvent(event, payload),
    log: (level, message, data) => logger.app("plugin", level, message, { data }),
  });
  agentExtensions.setSessionHost(extensionSessionHost);
  const emitAgentEvent = (envelope: AgentEventEnvelope) => {
    // A terminal event for a turn that no longer owns its session must not clear
    // the current turn's state in Agent Host or the renderer. Persistence is a
    // separate call, so dropping it here still archives it as history.
    if (isStaleTerminalEvent(envelope)) return;
    runtimeState.agentHostBridge?.ingest(envelope);
    sendToRenderer(IPC.event.agentMessage, envelope);
  };
  const activeToolCalls = new Map<
    string,
    {
      sessionId: string;
      toolCallId: string;
      toolName: string;
      startedAt: number;
      turnId?: string;
      parentToolCallId?: string;
      nestedParentToolCallId?: string;
      agentName?: string;
      commandShape?: ShellCommandShape;
    }
  >();
  const toolKey = (sessionId: string, toolCallId: string) => `${sessionId}:${toolCallId}`;
  /**
   * A crashed turn whose session moved on can never finalize: the newer turn's
   * teardown is not this cleanup's to run, and the crashed turn's records must
   * not be left behind. The finalizer refuses the settlement for a turn that no
   * longer owns the session and drops exactly those records.
   */
  // The sidecar is dead, so this release path can never be reached while the
  // crashed sidecar's tail is unknown: callers pass the classified code down.
  const releaseCrashedTurn = (sessionId: string, crashedTurnId: string, errorCode: string) =>
    finishTurn(sessionId, "aborted", errorCode, {
      turnId: crashedTurnId,
    });

  /**
   * Unwind one session after the agent sidecar exited unexpectedly. Its own
   * function so the ownership re-check after each await is explicit: the session
   * can start a newer turn while this cleanup is suspended.
   */
  const settleCrashedSession = async (
    sessionId: string,
    crashedTurnId: string,
    // Classified by the caller from the dead sidecar's stderr tail: the
    // durable turn row names the real failure instead of an unrelated
    // plan-approval code (issue #1077).
    errorCode: string,
  ): Promise<void> => {
    const executionId = approvedExecutionIdsBySession.get(sessionId);
    if (runtimeState.host) {
      await runtimeState.host.call("plans.abort", { sessionId }).catch(() => undefined);
    }
    // A newer turn may own the session by now; this cleanup is the old one's.
    // It must still not leave the crashed turn's records behind.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    // No final row is coming from a dead sidecar: keep whatever the reply had
    // streamed so far as an aborted transcript row (D299).
    await inflightCheckpointer.flush(sessionId);
    // The flush awaits too, so a newer turn can have started and checkpointed
    // while it ran. `settle` discards the session's pending checkpoint outright,
    // so it is reached only for the turn that still owns the session, and it is
    // called synchronously right after this check: no await in between.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    inflightCheckpointer.settle(sessionId);
    await finishTurn(sessionId, "aborted", errorCode, {
      recoverInflight: true,
      turnId: crashedTurnId,
    });
    if (executionId) {
      await finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
  };
  const wireSidecar = (s: AgentSidecar) => {

  s.onNotification((method, params) => {
    if (method === "native.agent.event") {
      // Native AgentSession already persisted the event to its canonical Pi
      // JSONL. It owns neither the Desktop outbox nor Host queue/turn state.
      sendToRenderer(IPC.event.agentMessage, params as AgentEventEnvelope);
      return;
    }
    if (method === "agent.event") {
      // Two runtimes answer this protocol with two vocabularies: the Node
      // sidecar already speaks this app's envelope, the Rust kernel sends its
      // own message shape (snake_case, `parts`, epoch-ms). Everything below —
      // persistence, transcript, tool log — reads one contract, so the
      // translation happens here and a frame it cannot address is reported
      // rather than silently shrinking the transcript.
      const envelope =
        s.runtime === "rust" ? adaptKernelEvent(params) : (params as AgentEventEnvelope);
      if (!envelope) {
        logger.app("runtime", "warn", "dropped an agent event the contract cannot address", {
          data: { runtime: s.runtime },
        });
        return;
      }
      const event = envelope.event;
      if (event.type === "tool_start") {
        activeToolCalls.set(toolKey(envelope.sessionId, event.toolCallId), {
          sessionId: envelope.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          startedAt: envelope.ts,
          turnId: envelope.turnId,
          parentToolCallId: envelope.parentToolCallId,
          nestedParentToolCallId: envelope.nestedParentToolCallId,
          agentName: envelope.agentName,
          commandShape: shellCommandShape(event.toolName, event.args),
        });
      } else if (event.type === "tool_end") {
        const key = toolKey(envelope.sessionId, event.toolCallId);
        const started = activeToolCalls.get(key);
        activeToolCalls.delete(key);
        const result = summarizeToolResult(event.result);
        const resultCode =
          typeof result.errorCode === "string"
            ? result.errorCode
            : typeof result.code === "string"
              ? result.code
              : undefined;
        logger.app(
          "tool",
          event.isError ? "error" : "info",
          event.isError ? "tool execution failed" : "tool execution completed",
          {
            sessionId: envelope.sessionId,
            turnId: envelope.turnId ?? started?.turnId,
            toolCallId: event.toolCallId,
            parentToolCallId: started?.parentToolCallId,
            nestedParentToolCallId: started?.nestedParentToolCallId,
            agentName: started?.agentName,
            ...(resultCode ? { code: resultCode } : {}),
            data: {
              toolName: started?.toolName ?? "unknown",
              outcome: event.isError ? "error" : "success",
              durationMs: started
                ? Math.max(0, envelope.ts - started.startedAt)
                : undefined,
              ...(started?.commandShape ? { commandShape: started.commandShape } : {}),
              result,
            },
          },
        );
      }
      emitAgentEvent(envelope);
      const persistedMessage = persistAgentEvent(envelope);
      if (persistedMessage) {
        // The renderer may have reloaded while a long-running tool was open.
        // Replay the completed row through the existing message_end contract so
        // it can append the row when the original tool_start is no longer in
        // the in-memory transcript.
        emitAgentEvent({
          ...envelope,
          event: { type: "message_end", message: persistedMessage },
        } satisfies AgentEventEnvelope);
      }
    }
    if (method === "agent.diagnostic") {
      const diagnostic = params as {
        kind?: unknown;
        sessionId?: unknown;
        turnId?: unknown;
        requestId?: unknown;
        data?: unknown;
      };
      if (
        diagnostic.kind === "turn_verification" &&
        typeof diagnostic.sessionId === "string" &&
        diagnostic.data &&
        typeof diagnostic.data === "object"
      ) {
        logger.app("session", "warn", "turn verification flagged", {
          sessionId: diagnostic.sessionId,
          ...(typeof diagnostic.turnId === "string" ? { turnId: diagnostic.turnId } : {}),
          event: "session.turn.verification",
          data: diagnostic.data,
        });
        return;
      }
      if (
        (diagnostic.kind === "compaction_failure" || diagnostic.kind === "compaction_shape") &&
        typeof diagnostic.sessionId === "string" &&
        typeof diagnostic.requestId === "string" &&
        diagnostic.data && typeof diagnostic.data === "object"
      ) {
        const isFailure = diagnostic.kind === "compaction_failure";
        logger.app(
          "session",
          isFailure ? "warn" : "info",
          isFailure ? "context compaction failed" : "context compaction request shape",
          {
            sessionId: diagnostic.sessionId,
            ...(typeof diagnostic.turnId === "string" ? { turnId: diagnostic.turnId } : {}),
            requestId: diagnostic.requestId,
            event: isFailure ? "session.compaction.failed" : "session.compaction.request_shape",
            data: diagnostic.data,
          },
        );
      }
      return;
    }
    // permissions.request reaches the renderer once, via wireHost; the
    // sidecar no longer relays it (agent-sidecar.setHost filters it out).
  });
  s.onExit(({ code, signal, intentional, stderrTail }) => {
    if (runtimeState.sidecar !== s) return;
    logger.flushChild("agent");
    const interruptedToolCalls = [...activeToolCalls.values()];
    activeToolCalls.clear();
    runtimeState.sidecar = null;
    steeringReplies.clear();
    if (intentional || isQuitting()) return;
    for (const tool of interruptedToolCalls) {
      logger.app("tool", "error", "tool execution interrupted", {
        sessionId: tool.sessionId,
        turnId: tool.turnId,
        toolCallId: tool.toolCallId,
        parentToolCallId: tool.parentToolCallId,
        nestedParentToolCallId: tool.nestedParentToolCallId,
        agentName: tool.agentName,
        data: {
          toolName: tool.toolName,
          outcome: "interrupted",
          durationMs: Math.max(0, Date.now() - tool.startedAt),
          reason: "agent_sidecar_exit",
          exitCode: code,
          signal,
        },
      });
    }
    // Classify the exit once, from the child's own stderr tail, and carry the
    // verdict into every settlement and log line below: a heap-exhaustion death
    // must not read as an unrelated plan-approval interruption (issue #1077).
    const crash = classifySidecarCrash(stderrTail);
    const crashErrorCode = sidecarCrashErrorCode(crash.kind);
    // A sidecar crash closes live approval waiters before the replacement
    // sidecar starts. This prevents an old renderer response from waking a
    // dead runtime and records the durable turn as interrupted.
    for (const sessionId of [...activeTurns.keys()]) {
      // Snapshot the turn this cleanup belongs to before the awaits below: the
      // session can start a new turn while this one is still unwinding, and a
      // late cleanup must not settle or abort that newer turn.
      const crashedTurnId = activeTurns.get(sessionId);
      if (!crashedTurnId) continue;
      void settleCrashedSession(sessionId, crashedTurnId, crashErrorCode).catch((error: unknown) => {
        // The crash handler cannot await this and the sidecar is already gone:
        // log the failure instead of leaving the rejection unhandled.
        logger.app("runtime", "warn", "crashed-turn settlement failed", {
          sessionId,
          data: String(error),
        });
      });
    }
    for (const [executionId] of claimedExecutionSessions) {
      void finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
    logger.app("runtime", "error", "agent sidecar exited unexpectedly", {
      data: {
        exitCode: code,
        signal,
        stderrTail,
        crashKind: crash.kind,
        ...(crash.marker ? { crashMarker: crash.marker } : {}),
      },
    });
    // A sidecar death is the agent half of the app disappearing. Its own log is
    // separate from the app channel, so the tail is the only place both halves
    // of the story sit in one file.
    writeCrashForensicsReport(
      dataDir,
      {
        kind: "child-exited",
        detail: {
          component: "agent",
          exitCode: code,
          signal,
          crashKind: crash.kind,
          stderrTail,
        },
      },
      (level, message, fields) =>
        logger.app("diagnostics", level, message, (fields ?? {}) as Record<string, unknown>),
    );
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "sidecar",
      restarting: true,
    });
    void superviseRestart("sidecar");
  });
  };
  const startSidecar = async (): Promise<void> => {

  const s = new AgentSidecar((text) => logger.child("agent", text));
  wireSidecar(s);
  // The directory a session's file tools work in: its isolated worktree
  // (ADR 0329), resolved by host-core from its own registry, or its project.
  const sessionFileRoot = async (sessionId: string): Promise<string | null> => {
    const host = runtimeState.host;
    if (!host) return null;
    const res = await host.call<{
      session: { projectPath?: string; worktree?: unknown } | null;
    }>("session.get", { id: sessionId, messageLimit: 1 });
    if (res?.session?.worktree) {
      const location = await host.call<{ path?: string }>("worktree.location", { sessionId });
      return location.path?.trim() || null;
    }
    return res?.session?.projectPath?.trim() || null;
  };
  s.setProjectInstructionResolver(async ({ sessionId, projectPath, path }) => {
    // The root is registered by Electron main from the host-owned session
    // record. The sidecar can provide a target path, never an arbitrary root.
    const instructions = projectPath?.startsWith("remote-project:")
      ? await loadInstructionChain(undefined) : await loadInstructionChain(projectPath, path);
    if (!projectPath || !runtimeState.host) return instructions;
    // An isolated session registers its worktree as the root (ADR 0329); the
    // group context stays keyed by the session's project, and the group's
    // other roots are not advertised inside the worktree.
    const project = sessionProjects.get(sessionId) ?? projectPath;
    const isolated = project !== projectPath;
    try {
      const result = await runtimeState.host.call<{
        context?: {
          roots?: Array<{ path?: string }>;
          instructions?: string;
        } | null;
      }>("project.group.context", { path: project });
      const roots = result.context?.roots ?? [];
      const rootGuide = !isolated && roots.length > 1
        ? [
            `Primary root: ${roots[0]?.path ?? projectPath}`,
            ...roots.slice(1).map((root) => `Additional root: ${root.path ?? ""}`),
            "Use an absolute path when reading or editing an additional root.",
          ].join("\n")
        : "";
      const groupInstructions = result.context?.instructions?.trim();
      if (!rootGuide && !groupInstructions) return instructions;
      return {
        entries: [
          ...(instructions?.entries ?? []),
          ...(rootGuide
            ? [{ source: "ChatGPT Project folders", content: rootGuide }]
            : []),
          ...(groupInstructions
            ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
            : []),
        ],
      };
    } catch {
      return instructions;
    }
  });
    // Request auth for a vendor account (ADR 0098). The sidecar names a provider
  // row it was launched with; main resolves that row's account and returns a
  // short-lived `ModelAuth`. The refresh token never crosses this boundary.
  /**
   * Extensions trusted for one session's project, in the shape the loader takes.
   *
   * The same filter and the same fields main hands the sidecar in
   * `session-launch`: a plugin that is not enabled for this project is in neither
   * set, so which host runs a hook or an extension tool never widens what may
   * run. The trust decision stays here; the bridge only loads what it is handed.
   */
  const trustedExtensionSpecs = (sessionId: string): TrustedExtensionSpec[] =>
    plugins
      .getAgentExtensions()
      .filter((extension) =>
        pluginActiveInProject(extension.pluginId, sessionProjects.get(sessionId) ?? null),
      )
      .map((extension) => ({
        id: extension.id,
        entry: extension.entry,
        label: extension.pluginName,
        source: "plugin" as const,
        root: extension.root,
      }));

  // The kernel cannot run a plugin's `stream`/`complete`, so main serves that
  // agent's transport on loopback for it (`plugin-agent-transport.ts`). Installed
  // here because this is where the session's trusted set is decided: the
  // endpoint resolves through the same filter and the same Runner, so a plugin
  // that may not run for a project cannot be reached through it either.
  installPluginAgentTransport({
    resolve: ({ sessionId, agentKey, modelId }) =>
      agentExtensions.agentTransport({
        sessionId,
        specs: trustedExtensionSpecs(sessionId),
        agentKey,
        modelId,
      }),
    log: (level, message, data) => logger.app("plugin", level, message, { data }),
  });

  s.setTrustedExtensionBridge({
    describe: (params) => {
      const sessionId = String(params.sessionId ?? "");
      return agentExtensions.describe({ sessionId, specs: trustedExtensionSpecs(sessionId) });
    },
    emitHook: (params) => {
      const sessionId = String(params.sessionId ?? "");
      const payload = params.payload;
      return agentExtensions.emitHook({
        sessionId,
        specs: trustedExtensionSpecs(sessionId),
        event: String(params.event ?? ""),
        payload: payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {},
      });
    },
    executeExtensionTool: (params) => {
      const sessionId = String(params.sessionId ?? "");
      return agentExtensions.executeExtensionTool({
        sessionId,
        specs: trustedExtensionSpecs(sessionId),
        toolName: String(params.toolName ?? ""),
        toolCallId: String(params.toolCallId ?? ""),
        args: params.args,
      });
    },
    publishCommands: (params) =>
      agentExtensions.publishCommands(
        String(params.sessionId ?? ""),
        Array.isArray(params.commands) ? (params.commands as any[]) : [],
      ),
    publishDiagnostics: (params) =>
      agentExtensions.publishDiagnostics(
        String(params.sessionId ?? ""),
        Array.isArray(params.diagnostics) ? (params.diagnostics as any[]) : [],
        Array.isArray(params.reports) ? (params.reports as any[]) : [],
      ),
    requestUi: (params) => agentExtensions.requestUi(params as any),
    configureModel: async (params) => {
      const sessionId = String(params.sessionId ?? "").trim();
      const result = await extensionSessionHost.configureModel({
        sessionId,
        mode: String(params.mode ?? "agent"),
        providerId: String(params.providerId ?? ""),
        modelId: String(params.modelId ?? ""),
        ...(typeof params.thinkingLevel === "string" ? { thinkingLevel: params.thinkingLevel } : {}),
      });
      return { ok: result.ok, session: result.session };
    },
    queuePush: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      return runtimeState.agentHostBridge.queue.push({
        sessionId: String(params.sessionId ?? ""),
        content: String(params.content ?? ""),
        ...(typeof params.idempotencyKey === "string" ? { idempotencyKey: params.idempotencyKey } : {}),
      });
    },
    queuePrioritize: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      await runtimeState.agentHostBridge.queue.prioritize(String(params.id ?? ""));
      return { ok: true };
    },
  });
  s.setVendorAuthResolver(async ({ providerId }) =>
    vendorOAuth.resolveAuth(providerId),
  );
  s.setSubagentModelResolver(async (key: string) => {
    const slash = key.indexOf("/");
    if (slash < 1) throw new Error("invalid model key");
    const providerPart = key.slice(0, slash);
    const modelId = key.slice(slash + 1);
    if (!modelId) throw new Error("empty model id");

    const allProviders = await listRuntimeProviders(false);
    const provider = findSubagentProviderSource(providerPart, allProviders);
    if (!provider) {
      throw new Error(subagentProviderLookupError(providerPart, allProviders));
    }

    // Check if the model has availableForSubagents enabled
    const binding = provider.models?.find(
      (m: any) => m.id === modelId || m.id.toLowerCase() === modelId.toLowerCase(),
    );
    if (!binding?.availableForSubagents) {
      throw new Error(
        `model "${modelId}" on provider "${provider.name}" is not enabled for delegation`,
      );
    }

    const isVendorAccount = provider.authKind === OAUTH_AUTH_KIND;
    let apiKey = "";
    if (!isVendorAccount && provider.authKind !== "none") {
      const secret = await runtimeState.host!.call<{ value?: string }>(
        "providers.getSecret",
        { id: provider.id },
      );
      apiKey = secret?.value ?? "";
      if (!apiKey) throw new Error(`provider "${provider.name}" has no API key`);
    }

    await modelsDevCatalog.ensureLoaded();
    modelsDevCatalog.configureAccount(provider);
    let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
    if (isVendorAccount) {
      const vendorBinding = await vendorOAuth.bindingFor(provider.id, modelId);
      if (!vendorBinding) throw new Error(`vendor "${provider.name}" does not offer "${modelId}"`);
      catalogModelConfig =
        vendorBinding.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
          providerId: provider.id,
          vendorKey: provider.vendorKey,
          baseUrl: vendorBinding.baseUrl ?? provider.baseUrl,
          apiStyle: vendorBinding.apiStyle ?? provider.apiStyle,
          modelId,
        });
    } else {
      catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl: provider.baseUrl,
        apiStyle: provider.apiStyle,
        modelId,
      });
    }
    const { modelConfig, capabilities } = effectiveSubagentModelConfig(
      provider,
      modelId,
      catalogModelConfig,
    );

    return {
      id: provider.id,
      name: provider.name,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      modelId,
      apiKey,
      ...(provider.authKind ? { authKind: provider.authKind } : {}),
      ...(provider.apiStyle ? { apiStyle: provider.apiStyle } : {}),
      supportsReasoning: capabilities.supportsReasoning,
      supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
  });
  // Agent-driven work panel preview (D100): open a workspace HTML file in
  // the embedded browser; live reload keeps it current through later edits.
  s.setLocalTool("GenerateImages", createImageGenerationTool({
    dataDir,
    getHost: () => runtimeState.host,
    resolveAuth: providerId => vendorOAuth.resolveAuth(providerId),
    resolveImageModel: async (provider, modelId) => {
      await modelsDevCatalog.ensureLoaded();
      return modelsDevCatalog.findModelOfType("image", {
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
      });
    },
    // Fake-IP tolerance belongs to the network policy, not to the proxy switch.
    allowFakeIp: () => relaxedNetworkPolicyEnabled(),
  }));
  // Structural search over the session's own files. Runs here because the
  // parser is a native addon; the shared module owns the grammar and rendering
  // rules so the tool cannot drift from its spec.
  s.setLocalTool(
    "AstSearch",
    createAstSearchTool({ getRoots: (sessionId) => browserHost.getFileRoots(sessionId) }),
  );
  // Structural rewrite: propose here, apply on request. Two tools rather than one
  // because "show me what would change" and "change it" are different decisions,
  // and the staged text is what keeps a codemod from overwriting a file the user
  // edited in between.
  const astEditStaging = new AstEditStaging();
  const astEditOptions = {
    getRoots: (sessionId: string) => browserHost.getFileRoots(sessionId),
    staging: astEditStaging,
  };
  s.setLocalTool("AstEdit", createAstEditTool(astEditOptions));
  s.setLocalTool("AstEditApply", createAstEditApplyTool(astEditOptions));
  // Read-only language intelligence (ADR 0401): navigation and diagnostics the
  // language server already computes. Nothing here can write, so these sit at
  // Risk::Low with Read and Grep instead of behind an approval card.
  const lspOptions = {
    getRoots: (sessionId: string) => browserHost.getFileRoots(sessionId),
    // A worktree session answers with its worktree, so the server indexes the tree
    // the tools actually edit rather than the project at large.
    getProjectRoot: (sessionId: string) => sessionFileRoot(sessionId),
  };
  s.setLocalTool("LspDefinition", createLspDefinitionTool(lspOptions));
  s.setLocalTool("LspReferences", createLspReferencesTool(lspOptions));
  s.setLocalTool("LspDiagnostics", createLspDiagnosticsTool(lspOptions));
  s.setLocalTool("BrowserPreview", async ({ args, sessionId }) => {
    const raw = String((args as { path?: unknown })?.path ?? "").trim();
    if (!raw) {
      return {
        ok: false,
        isError: true,
        content: "BrowserPreview: `path` is required.",
      };
    }
    let roots: readonly string[];
    try {
      roots = await browserHost.getFileRoots(sessionId);
    } catch (error) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const file = roots.map((root) => resolveLocalFile(raw, root)).find((path) => path !== null);
    if (!file) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: "${raw}" does not resolve to an existing file inside this session's project or scratch directory.`,
      };
    }
    const preview = await browserHost.previewFile();
    if (!preview.ok) {
      return {
        ok: false,
        isError: true,
        content: preview.content,
      };
    }
    await browserHost.openTab({ path: file }, sessionId);
    return {
      ok: true,
      content: `Opened a new Browser tab for ${raw}. Its page stays available in the background, and live reload updates it when the file or sibling assets change.`,
    };
  });
  // Plugin skills (D174): the model loads a declared skill document by id.
  // Served in main because the plugin runtime — and the plugin directories —
  // live here, not in host-core.
  s.setLocalTool("Skill", async ({ args, sessionId }) => {
    const id = String((args as { id?: unknown })?.id ?? "").trim();
    if (!id) {
      // The runtime answers a listing from the catalog it holds, so main is only
      // reached with an id. Kept as a refusal rather than an empty success: a
      // caller that asked for a document must not read "no document" as one.
      return {
        ok: false,
        isError: true,
        content: "Skill: `id` is required to load a document. Call Skill with no arguments to list the library.",
      };
    }
    const projectPath = sessionProjects.get(sessionId) ?? null;
    try {
      await assertBuiltinSkillEnabled(id, disabledBuiltinSkills);
      // Bundled skills answer first; they are not owned by any plugin. A user
      // skill is looked up next, and only then a plugin's — the ids cannot
      // collide, since a plugin skill id always carries a `<pluginId>/` prefix.
      const skill: LoadedSkillDocument =
        loadBuiltinSkillBody(id) ??
        (await loadUserSkillBody(id, projectPath)) ??
        plugins.loadSkillBody(id);
      // Nothing resolved: say so instead of counting a load of a document that
      // does not exist. Recording first (the original order) turned every typo
      // into a real "used once" badge on a skill nobody ever wrote.
      if (!skill) {
        return {
          ok: false,
          isError: true,
          content: `Skill: no skill has the id \`${id}\`. Call Skill with no arguments to list the library.`,
        };
      }
      // Count the load before answering, but never fail it: a bookkeeping write
      // that loses a race with a host restart costs a badge, not the document.
      // Built-in and plugin skills are not in the user library, and the host
      // answers `recorded: false` for them without an error.
      if (runtimeState.host) {
        await runtimeState.host
          .call("skills.recordUse", {
            id,
            ...(projectPath ? { projectPath } : {}),
          })
          .catch((error: unknown) => {
            logger.app("runtime", "warn", "skill usage was not recorded", {
              event: "skill.recordUseFailed",
              data: { error: error instanceof Error ? error.message : String(error) },
            });
          });
      }
      return {
        ok: true,
        content: formatSkillToolContent(skill, listSkillResources(skill.location)),
      };
    } catch (error) {
      const userIds = (await activeUserSkills(projectPath ?? undefined)).map(
        (skill) => skill.id,
      );
      const pluginIds = plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => skill.id);
      const available = [...userIds, ...pluginIds].join(", ");
      return {
        ok: false,
        isError: true,
        content: `Skill: ${error instanceof Error ? error.message : String(error)}.${
          available ? ` Available skills: ${available}.` : ""
        }`,
      };
    }
  });
  // Plugin authoring (D171): scaffold, validate and package a plugin without
  // leaving the session. Paths stay inside the open workspace.
  registerPluginDevTools(s, {
    resolveWorkspace: async (sessionId) => {
      try {
        return await sessionFileRoot(sessionId);
      } catch {
        return null;
      }
    },
    registerDevPlugin: async (path) => {
      if (!runtimeState.host) throw hostUnavailable();
      const loaded = await runtimeState.host.call<{ plugin?: { permissions?: string[] } }>(
        "plugins.loadDev",
        { path },
      );
      return loaded.plugin?.permissions ?? [];
    },
    loadPlugin: async (path, permissions) => {
      const manifest = await plugins.loadFromPath(path, permissions ?? [], {
        development: true,
      });
      plugins.watchDevPlugin(manifest.id);
      for (const toast of plugins.drainToasts()) {
        sendToRenderer(IPC.event.toast, { message: toast });
      }
      sendToRenderer(IPC.event.pluginChanged,{ reason: "scaffold" });
    },
  });
  runtimeState.sidecar = s;
  if (runtimeState.host) s.setHost(runtimeState.host);
  await s.call("sidecar.configure", {
    hostBinary: runtimeState.host?.binaryPath,
    dataDir,
    networkProxy: currentNetworkProxy(),
    systemProxyRelayUrl: currentSystemProxyRelayUrl(),
  });
  logger.app("runtime", "info", "agent sidecar configured");
  };

  const pumpSuperAgent = async (
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) throw hostUnavailable();
    const localModel = localModelSpec(resourcesPath);
    return sidecar.call("superagent.pump", {
      ...params,
      ...(localModel ? { localModel } : {}),
    });
  };

  const warmupSuperAgent = async (
    params: { localModel?: Record<string, unknown> } = {},
  ): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) return undefined;
    const localModel = params.localModel ?? localModelSpec(resourcesPath);
    return sidecar.call("superagent.warmup", {
      ...params,
      ...(localModel ? { localModel } : {}),
    });
  };

  /**
   * The kernel's supervisor state for one router session (ADR 0436). `null` when
   * the sidecar is not running: the caller then saves nothing and restores nothing,
   * which is the same behaviour as before this existed.
   */
  const snapshotSuperAgent = async (params: { sessionId: string }): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) return null;
    const answer = (await sidecar.call("superagent.state", params)) as
      | { state?: unknown }
      | undefined;
    return answer?.state ?? null;
  };

  /**
   * The work items the supervisor holds. An empty list when the sidecar is not
   * running: a dock with nothing to show renders nothing, which is also what an
   * app with the supervisor off should do.
   */
  const listSuperAgentItems = async (params: { sessionId: string }): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) return { items: [] };
    return sidecar.call("superagent.items", params);
  };

  const runSupervisorWatchdog = async (params: { sessionId: string }): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) return { interventions: [], notices: 0 };
    return sidecar.call("superagent.watchdog", params);
  };

  const setSuperAgentPolicy = async (params: {
    sessionId: string;
    policy: Record<string, unknown>;
  }): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) throw hostUnavailable();
    return sidecar.call("superagent.policy", params);
  };

  const stopSuperAgentItem = async (params: {
    sessionId: string;
    itemId: string;
    reason?: string;
  }): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) throw hostUnavailable();
    return sidecar.call("superagent.itemStop", params);
  };

  const configureSuperAgent = async (
    sessionId: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) throw hostUnavailable();
    return sidecar.call("superagent.configure", { sessionId, ...(params ?? {}) });
  };

  const submitSuperAgentTrigger = async (
    trigger: Record<string, unknown>,
  ): Promise<unknown> => {
    const sidecar = runtimeState.sidecar;
    if (!sidecar) throw hostUnavailable();
    return sidecar.call("superagent.trigger", { trigger });
  };

  return {
    emitAgentEvent,
    wireSidecar,
    startSidecar,
    pumpSuperAgent,
    warmupSuperAgent,
    snapshotSuperAgent,
    listSuperAgentItems,
    setSuperAgentPolicy,
    runSupervisorWatchdog,
    stopSuperAgentItem,
    configureSuperAgent,
    submitSuperAgentTrigger,
  };
}
