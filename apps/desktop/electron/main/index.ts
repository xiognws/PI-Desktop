import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  session,
  WebContentsView,
} from "electron";
import { join } from "node:path";
import {
  createDefaultLocalAppDeps,
  createLocalAppCatalog,
  type LocalAppCatalog,
} from "./local-apps";
import {
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  disposeSystemProxyRelay,
  ensureSystemProxyRelay,
  testNetworkProxy,
} from "./network-proxy";
import { installInsecureEndpointNotice } from "./network-notice";
import {
  APP_VERSION,
  IPC,
  IPC_WHITELIST,
  isActiveInProject,
  resolveSupervisorMode,
  supervisorPolicySettings,
  type ActivationScope,
  type AgentEventEnvelope,
  type AppSettings,
  type CloseBehavior,
  type KeybindingOverrides,
  type PlanExecutionFinishStatus,
} from "@pi-workspace/shared";
import { AgentExtensionBridge } from "./agent-extensions";
import {
  knownProjectGroups,
  pluginWorkspaceInfo,
  refreshProjectGroups,
} from "./workspace-roots";
import { PersistenceOutbox } from "./persistence-outbox";
import { Logger } from "./logger";
import {
  describeError,
  installMainProcessErrorHandlers,
  setMainProcessFatalHandler,
} from "./main-process-errors";
import {
  ModelsDevCatalog,
  catalogModelConfigFor,
} from "./models-dev-catalog";
import { userComponentPath } from "./user-components.ts";
import { VendorOAuth } from "./oauth";
import { AppUpdaterController } from "./updater";
import {
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH,
  type WorkPanelReservationState,
} from "./work-panel-window";
import { InflightCheckpointer } from "@pi-workspace/host-runtime";
import { withGitBranch } from "./workspace-git";
import { hasSingleInstanceLock, isDevelopmentBuild } from "./installation";
import {
  electLeaderInstance,
  ensureInstanceRuntimeDir,
  pruneInstanceRuntimeDirs,
  releaseLeaderInstance,
} from "./runtime/instance";
import { getStorageBootstrap } from "./storage/bootstrap";
import { createPlanUiProbe } from "./plan-ui-probe";
import { registerIpcHandlers } from "./ipc/register";
import { createInAppProviderSupervisor } from "./providers/ipc";
import { installGenUiPermissionHandlers } from "./gen-ui-permissions";
import { AutotestService } from "../autotest/service";
import { recoverAutotestWorkbench } from "../autotest/prompt";
import { normalizeContextText } from "../autotest/context";
import {
  autotestWorkbenchUrl,
  createAutotestWindow,
  registerAutotestWorkbenchOpener,
  type AutotestWindowLike,
} from "../autotest/window";
import {
  AutotestWorkbenchView,
  type WorkbenchViewLike,
} from "../autotest/workbench-view";
import { getActiveRemoteHostsBoot } from "./bootstrap/remote-hosts";
import { MainProcessState } from "./bootstrap/main-state";
import { registerApplicationActivation } from "./bootstrap/app-activation";
import { createHostRuntime } from "./runtime/host";
import { createSidecarRuntime } from "./runtime/sidecar";
import {
  createSuperAgentBridge,
  SUPERVISOR_ROUTER_SESSION,
  type SuperAgentDecisionSummary,
} from "./super-agent-bridge";
import { createBackgroundTaskFeed } from "./supervisor-task-events";
import {
  readSupervisorState,
  writeSupervisorState,
} from "./super-agent-state";
import { createEventPersistence } from "./runtime/event-persistence";
import { createAgentEventBatcher, isStreamedAgentEvent } from "./runtime/agent-event-batcher";
import { focusedSessionId } from "./runtime/focused-session";
import { createHealthCounters, createHealthSampler } from "./runtime/health-sample";
import { catalogs, resolveLocale } from "@pi-workspace/i18n";
import { createPlanRuntime } from "./runtime/plans";
import { createModeServices } from "./runtime/mode-services";
import { createRuntimeLifecycle } from "./runtime/lifecycle";
import {
  createProviderCatalogRuntime,
} from "./runtime/provider-catalog";
import { createSessionLaunchRuntime } from "./runtime/session-launch";
import { createSessionCoordination } from "./runtime/session-coordination";
import { createSmartRouting } from "./runtime/smart-routing";
import { createScheduledRuntime } from "./runtime/scheduled";
import { createDesktopServices } from "./services/desktop-services";
import { createPluginServices } from "./services/plugin-services";
import type { ComposerSuggestionAnswer } from "./services/composer-suggestion";
import { wirePluginThemeRuntimeServices } from "./plugin-theme-services";
import { createSessionCollaborationService } from "./services/session-collaboration";
import {
  createApplicationLifecycle,
} from "./bootstrap/app-lifecycle";
import { registerApplicationStartup } from "./bootstrap/startup";
import { createLauncher } from "./bootstrap/launcher";
import { createWorkPanelRuntime } from "./bootstrap/work-panel";
import { createCloseBehaviorRuntime } from "./bootstrap/close-behavior";
import { registerShutdownHandlers } from "./bootstrap/shutdown";
import { createStartupResumeTracker } from "./runtime/startup-resume";
import { disposeLspServers, shutdownLspSessions } from "./lsp/tools";
import { stripWinLongPrefix } from "./path-utils";
import { getModuleDirectory } from "./module-path";
import { hostUnavailable } from "./ipc/host-unavailable";

// Native resize streams can pause briefly while the pointer crosses a display
// scale boundary. Keep recovery out of that gesture and only run it after the
// bounds have been stable for one short interaction window.
const WINDOW_BOUNDS_SETTLE_MS = 300;
const WORK_PANEL_NATIVE_RESIZE_SETTLE_MS = 180;
const WORK_PANEL_CHAT_RESIZE_SETTLE_MS = WINDOW_BOUNDS_SETTLE_MS + 120;

const mainState = new MainProcessState();
const {
  launcherState,
  windowLifecycleState,
  runtimeState,
  applicationLifecycleState,
  applicationAppearanceState,
  planRuntimeState,
  startupState,
  shutdownState,
  windowsAllowedToClose,
} = mainState;

const getHost = () => mainState.host;
const getMainWindow = () => mainState.mainWindow;
const getSidecar = () => mainState.sidecar;

let applicationLifecycle: ReturnType<typeof createApplicationLifecycle> | null = null;
let launcherRuntime: ReturnType<typeof createLauncher> | null = null;
let closeBehaviorRuntime: ReturnType<typeof createCloseBehaviorRuntime> | null = null;
const showPluginLauncherForLifecycle = (): Promise<void> => {
  if (!launcherRuntime) {
    return Promise.reject(new Error("launcher is not initialized"));
  }
  return launcherRuntime.showPluginLauncher();
};
const applyPluginLauncherShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyPluginLauncherShortcut(keybindings);
};
const applyToggleWindowShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyToggleWindowShortcut(keybindings);
};
const applyCloseBehaviorForLifecycle = (next: CloseBehavior) => {
  if (!closeBehaviorRuntime) {
    throw new Error("close behavior runtime is not initialized");
  }
  closeBehaviorRuntime.applyCloseBehavior(next);
};
const askCloseBehaviorForLifecycle = (
  window: BrowserWindow,
): Promise<CloseBehavior | null> => {
  if (!closeBehaviorRuntime) {
    return Promise.reject(new Error("close behavior runtime is not initialized"));
  }
  return closeBehaviorRuntime.askCloseBehavior(window);
};

const workPanelRuntime = createWorkPanelRuntime({
  state: windowLifecycleState,
  windowMinWidth: WINDOW_MIN_WIDTH,
  chatResizeSettleMs: WORK_PANEL_CHAT_RESIZE_SETTLE_MS,
});
const {
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  markWorkPanelChatResizeActive,
  classifyDisplayTransition,
  applyWorkPanelReservation,
} = workPanelRuntime;

const desktopServices = createDesktopServices({
  getLogger: () => logger,
  getMainWindow,
});
const {
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  recordPastedClipboardFiles,
  safeOpenExternal,
} = desktopServices;

const storage = getStorageBootstrap();
const dataDir = storage.preferences.roots.data;
// The plugin runtime resolves this root from the environment rather than taking
// it as a parameter, and a profile split across two directories is the
// divergence D236 closes.
process.env.PI_DESKTOP_DATA_DIR = dataDir;
// host-core records which build seeded the preinstalled plugins, and the child
// process cannot ask Electron for it. Set here rather than inside the host
// wrapper so the value is in place before anything spawns it.
process.env.PI_DESKTOP_APP_VERSION = app.getVersion();
// Which client this process is. Several instances may share the data directory,
// and every runtime artefact of a running process lives under
// `<dataDir>/runtime/<pid>/`; children (sidecar, autotest engine, plugin tools)
// inherit this so they read the same slice instead of a sibling's.
process.env.PI_DESKTOP_INSTANCE_PID = String(process.pid);

// Agent extensions (D387/D388, ADR 0214): plugins contribute the modules,
// the sidecar loads them; this bridge carries commands, diagnostics, and
// prompts between the two.
const agentExtensions = new AgentExtensionBridge({
  hasRenderer: () =>
    !!mainState.mainWindow &&
    !mainState.mainWindow.isDestroyed() &&
    !mainState.mainWindow.webContents.isDestroyed(),
  onChanged: () => sendToRenderer(IPC.event.pluginChanged, { reason: "agentExtensions" }),
  onPrompt: (prompt) => {
    logger.app("plugin", "info", "extension prompt", {
      sessionId: prompt.sessionId,
      data: { promptId: prompt.promptId, kind: prompt.request.kind, extensionId: prompt.extensionId },
    });
    sendToRenderer(IPC.event.extensionsUiPrompt, prompt);
  },
  onToast: (message) => sendToRenderer(IPC.event.toast, { message }),
  onStatus: (event) => sendToRenderer(IPC.event.extensionsStatus, event),
});

const logger = new Logger(
  dataDir,
  isDevelopmentBuild ? "debug" : "info",
  { mirrorConsole: isDevelopmentBuild },
);

/**
 * Who owns the machine-wide resources of this installation.
 *
 * The tray, the process-wide accelerators, the scheduled-task poll and the
 * update check may exist once per machine while several windows share one data
 * directory, so they are bound to the elected leader. Every instance still gets
 * its own window, its own host-core and its own runtime directory; a follower
 * simply does not take what would duplicate the leader.
 *
 * Elected here — before the window, the tray or any accelerator exists — and
 * released on the committed quit, so the next launch does not have to wait for
 * a liveness probe to discover that the leader is gone.
 */
const instanceStartedAt = new Date().toISOString();
// Slices of instances that are gone: a crashed run leaves a descriptor naming a
// port nothing listens on, and nothing else would ever remove it.
const prunedInstances = pruneInstanceRuntimeDirs(dataDir);
ensureInstanceRuntimeDir(dataDir);
const leaderElection = electLeaderInstance({
  dataDir,
  startedAt: instanceStartedAt,
});
const isInstanceLeader = () => leaderElection.leader;
logger.app(
  "lifecycle",
  "info",
  leaderElection.leader
    ? "instance leads this installation"
    : "instance follows the leader",
  {
    data: {
      instancePid: process.pid,
      leaderPid: leaderElection.leader ? process.pid : (leaderElection.lock?.pid ?? null),
      ...(prunedInstances.length > 0 ? { prunedInstances } : {}),
    },
  },
);
app.once("will-quit", () => {
  releaseLeaderInstance({ dataDir });
});

/**
 * In-app model providers (WorkBuddy and any future one): the app owns their
 * loopback gateway, the provider row pointing at it and its loopback key. Built
 * once here — after `logger`, which it logs through — so the IPC surface and the
 * boot sequence share one supervisor.
 */
const inAppProviders = createInAppProviderSupervisor({ getHost, logger });
installMainProcessErrorHandlers({
  emit: (record) => {
    logger.app("runtime", "error", record.message, {
      code: record.code,
      data: { recoverable: record.recoverable, detail: record.detail },
    });
  },
});

// A fatal main-process error gets one honest restart instead of a process that keeps
// serving with state nobody can reason about: the record is already logged, so the next
// launch can report it, and Crashpad has whatever dump the crash left behind.
setMainProcessFatalHandler((record) => {
  logger.app("runtime", "error", "fatal main-process error: restarting", {
    code: record.code,
    data: { kind: record.kind },
  });
  // `app.exit` rather than `quit`: quit runs before-quit handlers that may be the very
  // code that threw, and the user is waiting on a window that no longer functions.
  app.exit(1);
});

const persistenceOutbox = new PersistenceOutbox(dataDir, (level, message, data) => {
  logger.app("persistence", level, message, { data });
});
const steeringReplies = new Set<string>();
const scheduledRuntime = createScheduledRuntime({
  dataDir,
  getHost,
  logger,
});
const { importLegacyScheduled } = scheduledRuntime;
// The reply currently streaming in each session, checkpointed to host-core so
// a quit or crash mid-reply keeps the text the user already saw (D299). A
// checkpoint is a best-effort write against a live host; the outbox is not
// involved because a stale checkpoint must never be replayed after the final
// row.
const inflightCheckpointer = new InflightCheckpointer(async (checkpoint) => {
  if (!mainState.host || !mainState.host.isAvailable()) return;
  await mainState.host.call(
    "session.saveInflightMessage",
    {
      sessionId: checkpoint.sessionId,
      turnId: checkpoint.turnId,
      message: checkpoint.message,
    },
    5_000,
  );
});

const updater = new AppUpdaterController({
  logger,
  send: sendToRenderer,
  currentVersion: APP_VERSION,
  isPackaged: !isDevelopmentBuild,
  getLocale: () => mainState.updaterLocale,
  readUpdateSettings: async () => {
    const host = getHost();
    if (!host?.isAvailable()) throw hostUnavailable();
    return host.call<{
      updatePreference?: unknown;
      lastNotifiedUpdateVersion?: unknown;
    }>("settings.get");
  },
  persistLastNotifiedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw hostUnavailable();
    await host.call("settings.set", { lastNotifiedUpdateVersion: version });
  },
  persistDismissedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw hostUnavailable();
    await host.call("settings.set", { updateDismissedVersion: version });
  },
});

/**
 * Vendor-account logins. Holds the pi-ai credential plumbing so tokens stay in
 * this process; the renderer sees progress events and the sidecar sees only
 * resolved request auth.
 */
const modelsDevCatalog = new ModelsDevCatalog({
  // A catalog the user put in their data directory wins: shipping a catalog is
  // how a first launch knows about models, not a claim about which gateway the
  // user actually has (ADR 0396 § components).
  catalogPath:
    userComponentPath(dataDir, "models.dev", "api.json") ??
    (app.isPackaged
      ? join(process.resourcesPath, "models.dev", "api.json")
      : join(app.getAppPath(), "resources", "models.dev", "api.json")),
});

const vendorOAuth = new VendorOAuth({
  call: <T,>(method: string, params?: unknown): Promise<T> => {
    const currentHost = getHost();
    if (!currentHost) throw hostUnavailable();
    return currentHost.call<T>(method, params);
  },
  emit: (event) => sendToRenderer(IPC.event.providersOauth, event),
  openExternal: async (url) => {
    await safeOpenExternal(url);
  },
  getPluginOAuthBridge: () => pluginServices.plugins,
  log: (level, message, data) => logger.app("provider", level, message, { data }),
  onAccountModels: (id, models) => modelsDevCatalog.setAccountModels(id, models),
  onAccountRemoved: (id) => modelsDevCatalog.deleteAccount(id),
  modelConfigFor: async ({ providerId, vendorKey, option }) => {
    await modelsDevCatalog.ensureLoaded();
    return catalogModelConfigFor(modelsDevCatalog, {
      providerId,
      vendorKey,
      baseUrl: option.baseUrl,
      apiStyle: option.apiStyle,
      modelId: option.modelId,
    });
  },
});

let sessionLaunchRuntime: ReturnType<typeof createSessionLaunchRuntime> | null = null;
const pluginServices = createPluginServices({
  dataDir,
  logger,
  isInstanceLeader,
  pluginActiveInProject,
  getMainWindow,
  getHost,
  sendToRenderer,
  safeOpenExternal,
  stripWinLongPrefix,
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  getUpdaterLocale: () => mainState.updaterLocale,
  getPluginPanelTheme: () => mainState.pluginPanelTheme,
  getAppearance: () => {
    if (!applicationLifecycle) {
      throw new Error("application lifecycle is not initialized");
    }
    return applicationLifecycle.resolveAppearance();
  },
  getWorkspacePath: currentWorkspacePath,
  resolveAgentRuntimeLaunch: (...args) => {
    if (!sessionLaunchRuntime) {
      throw new Error("session launch runtime is not initialized");
    }
    return (
      sessionLaunchRuntime.resolveAgentRuntimeLaunch as (
        ...args: any[]
      ) => Promise<any>
    )(...args);
  },
  /**
   * The live turn of one session, read through the one map that owns turn
   * identity. Bound lazily because `activeTurns` is declared below, next to the
   * coordination instance that reads it too.
   */
  getActiveTurn: (sessionId) => activeTurns.get(sessionId) ?? null,
  /** The same scope lookup every plugin view IPC consults. */
  isPluginActiveInProject: (pluginId) => pluginActiveInProject(pluginId, currentWorkspacePath()),
  vendorOAuth,
});
const {
  plugins,
  userMcp,
  mcpOAuth,
  pluginScopes,
  sessionProjects,
  pluginPanels,
  pluginViews,
  browserHost,
  announceTurnEnded,
} = pluginServices;

const providerCatalogRuntime = createProviderCatalogRuntime({
  getHost,
  modelsDevCatalog,
});
const {
  bindingForModel,
  effectiveSubagentModelConfig,
  enrichProvider,
  enrichProviderList,
  sessionCapabilityContext,
  enrichSession,
  normalizeSettings,
  validateSettingsWrite,
  normalizeThinkingLevel,
  listRuntimeProviders,
} = providerCatalogRuntime;

// Smart mode: the one router instance. It watches turn events for the signals a
// prompt cannot carry (did the last turn call a tool, did it fail) and answers
// the tier question for every turn of a session that runs on a pair.
const smartRouting = createSmartRouting({
  logger,
  statePath: join(dataDir, "smart-routing.json"),
});

const createdSessionLaunchRuntime = createSessionLaunchRuntime({
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath: currentWorkspacePath,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
  smartRouting,
});
sessionLaunchRuntime = createdSessionLaunchRuntime;
const {
  refreshUserMcp,
  activeUserSkills,
  activeUserSubagentDocuments,
  disabledBuiltinSubagents,
  disabledBuiltinSkills,
  runtimeDisabledBuiltinSkills,
  loadUserSkillBody,
  resolveEffectiveCommandShell,
  resolveAgentRuntimeLaunch,
} = createdSessionLaunchRuntime;

/**
 * Refresh the cached plugin scopes from a `plugins.list` payload.
 *
 * Anything that changes a scope goes through host-core, so every read of the
 * list is also the moment to re-learn them.
 */
function rememberPluginScopes(list: Array<{ id?: string; scope?: ActivationScope }>): void {
  pluginScopes.clear();
  for (const plugin of list) {
    if (typeof plugin?.id === "string" && plugin.scope) {
      pluginScopes.set(plugin.id, plugin.scope);
    }
  }
}

/**
 * Whether a loaded plugin's contributions apply to `projectPath`.
 *
 * `enabled` is already implied — a disabled plugin is never loaded into the
 * runtime — so only the scope is consulted here. A plugin with no cached scope
 * counts as global, which is what every plugin installed before scopes existed
 * was.
 */
function pluginActiveInProject(pluginId: string, projectPath: string | null | undefined): boolean {
  const scope = pluginScopes.get(pluginId);
  if (!scope) return true;
  return isActiveInProject({ enabled: true, scope }, projectPath);
}

/**
 * The workspace the window is showing, from the cache Main keeps in sync with
 * every `workspace.get` / open-folder result. Synchronous on purpose: scope
 * filtering runs inside IPC handlers that must not await the host.
 */
function currentWorkspacePath(): string | null {
  return (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath ?? null;
}

/** Push a panel event to detached windows and docked views. */
function broadcastPluginPanelEvent(event: string, payload: unknown): void {
  pluginPanels.broadcast(event, payload);
  pluginViews.broadcast(event, payload);
}

function setCurrentWorkspacePath(path: string | null): void {
  const previous = currentWorkspacePath();
  (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath = path;
  if (previous === path) return;
  const payload = pluginWorkspaceInfo(path);
  broadcastPluginPanelEvent("workspace:changed", payload);
  plugins.broadcastEvent("workspace:changed", [payload]);
  // The group snapshot starts cold, so this first push can only carry the bare
  // workspace. Fetch the project's folders once and repeat it, so a plugin that
  // was already open sees them without waiting for the next switch; every later
  // switch finds the snapshot warm and broadcasts exactly once (ADR 0263).
  if (knownProjectGroups() === null) {
    void refreshProjectGroups(mainState.host).then((changed) => {
      if (!changed) return;
      const enriched = pluginWorkspaceInfo(currentWorkspacePath());
      broadcastPluginPanelEvent("workspace:changed", enriched);
      plugins.broadcastEvent("workspace:changed", [enriched]);
    });
  }
}

/**
 * Deliver one payload to the renderer frame, if there is a frame to deliver to.
 *
 * The per-token stream events do not come straight here: `sendToRenderer`
 * coalesces them first (see `runtime/agent-event-batcher`).
 */
function deliverToRenderer(channel: string, payload: unknown) {
  if (!IPC_WHITELIST.has(channel)) return;
  const window = mainState.mainWindow;
  if (
    !window ||
    window.isDestroyed() ||
    window.webContents.isDestroyed()
  ) {
    return;
  }
  try {
    window.webContents.send(channel, payload);
  } catch {
    // The renderer's main frame can be disposed — the window closed while the
    // app keeps running (macOS dock, resident tray) or a teardown race where
    // webContents.isDestroyed() has not flipped yet — before the send reaches
    // it. Notifying a gone frame is routine teardown, never an error:
    // supervision must keep running with no window attached.
  }
}

/**
 * Per-token agent events are coalesced on the way out.
 *
 * Six sessions streaming at once emit some three hundred `message_update`
 * messages a second, each one a structured clone plus a renderer-side list
 * scan. Holding them for one short window turns that into a text refresh a
 * person cannot tell apart from the original stream.
 */
const agentEventBatcher = createAgentEventBatcher({
  send: (envelope) => deliverToRenderer(IPC.event.agentMessage, envelope),
  // The session the user last opened keeps the fast window; the rest fall back
  // to the slower one, so six streaming sessions no longer cost six times the
  // renderer's attention for the five nobody is reading.
  focusedSessionId: () => focusedSessionId(),
});

/**
 * Counters and a minute-by-minute sample of what this process is carrying.
 *
 * A run killed from outside leaves no exit reason and no dump; the sample is
 * what turns "it vanished" into numbers (memory per process, live turns, agent
 * events per second) that a later run can be compared against.
 */
const healthCounters = createHealthCounters();
const healthSampler = createHealthSampler({
  counters: healthCounters,
  runningTurns: () => activeTurns.size,
  appMetrics: () => app.getAppMetrics(),
  log: (sample) => logger.app("diagnostics", "info", "runtime.health.sample", { data: { ...sample } }),
});

function sendToRenderer(channel: string, payload: unknown) {
  applicationLifecycle?.traySessions.observeEvent(channel, payload);
  applicationLifecycle?.taskbarUnreadBadge.observeEvent(channel, payload);
  if (channel === IPC.event.pluginChanged) {
    applicationLifecycle?.applyNativeThemeSource({
      theme: applicationAppearanceState.appThemePreference,
    });
  }
  if (channel === IPC.event.agentMessage) {
    healthCounters.agentEvent();
    if (isStreamedAgentEvent(payload)) {
      healthCounters.streamEvent();
      agentEventBatcher.push(payload);
      return;
    }
  }
  deliverToRenderer(channel, payload);
}

installInsecureEndpointNotice(sendToRenderer);

applicationLifecycle = createApplicationLifecycle({
  getRunningSessionIds: () => activeTurns.keys(),
  state: windowLifecycleState,
  appState: applicationLifecycleState,
  appearanceState: applicationAppearanceState,
  dataDir,
  isDevelopmentBuild,
  windowsAllowedToClose,
  windowMinWidth: WINDOW_MIN_WIDTH,
  windowMinHeight: WINDOW_MIN_HEIGHT,
  windowBoundsSettleMs: WINDOW_BOUNDS_SETTLE_MS,
  workPanelNativeResizeSettleMs: WORK_PANEL_NATIVE_RESIZE_SETTLE_MS,
  applyWorkPanelReservation,
  markWorkPanelChatResizeActive,
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  classifyDisplayTransition,
  sendToRenderer,
  safeOpenExternal,
  showPluginLauncher: showPluginLauncherForLifecycle,
  askCloseBehavior: askCloseBehaviorForLifecycle,
  applyCloseBehavior: applyCloseBehaviorForLifecycle,
  browserHost,
  pluginViews,
  plugins,
  logger,
  refreshReleaseNotes: () => updater.refreshReleaseNotes(),
  applyPluginLauncherShortcut: applyPluginLauncherShortcutForLifecycle,
  applyToggleWindowShortcut: applyToggleWindowShortcutForLifecycle,
  broadcastPluginPanelEvent,
  getHost,
  isInstanceLeader,
});
const {
  applyDevelopmentBranding,
  hasVisibleWindow,
  restoreMainWindow,
  toggleMainWindow,
  createTray,
  markMenuRendererReady,
  ensureWindow,
  dispatchApplicationMenuCommand,
  executeNativeMenuAction,
  dispatchNativeMenuAction,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  disposePowerSaveBlockers,
  applyApplicationMenuSettings,
  applyAppThemePreference,
  broadcastAppearance,
  flushPendingApplicationMenuCommands,
} = applicationLifecycle;

wirePluginThemeRuntimeServices({
  plugins,
  getHost,
  sendToRenderer,
  applyAppThemePreference,
  broadcastAppearance,
});

closeBehaviorRuntime = createCloseBehaviorRuntime({
  state: windowLifecycleState,
  dataDir,
  getLocale: () => mainState.updaterLocale,
  createTray,
  logger,
});
const {
  applyCloseBehavior,
  confirmQuitDialog,
  markLifecycleDialogRendererReady,
  respondLifecycleDialog,
} = closeBehaviorRuntime;

const createdLauncher = createLauncher({
  state: windowLifecycleState,
  launcherState,
  appState: applicationLifecycleState,
  getHost,
  logger,
  safeOpenExternal,
  toggleMainWindow,
  dataDir,
  isInstanceLeader,
});
launcherRuntime = createdLauncher;
const {
  prewarmPluginLauncher,
  togglePluginLauncher,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
} = createdLauncher;

/** sessionId → open host turn id, for turn bookkeeping across agent events. */
const activeTurns = new Map<string, string>();
/**
 * Remembers the live turns on disk, so the next start can resume what a quit —
 * or a crash — left unfinished. Reads the previous run's snapshot on
 * construction, before anything overwrites it.
 */
const startupResume = createStartupResumeTracker({
  dataDir,
  liveSessions: () =>
    [...activeTurns.entries()].map(([sessionId, turnId]) => ({ sessionId, turnId })),
  log: (message, data) => logger.app("lifecycle", "info", message, data ? { data } : undefined),
});
/** Host-verified completion turns whose first settled reply may be silent. */
const completionNoticeTurns = new Set<string>();
/** Plan submission turns end without a task-complete notification. */
const planSubmissionTurnIds = new Set<string>();
/** sessionId → host execution id for an approved plan currently dispatched. */
const approvedExecutionIdsBySession = new Map<string, string>();
/** executionId → durable execution turn identity. */
const approvedExecutionTurns = new Map<
  string,
  { sessionId: string; turnId: string }
>();
/** Claimed executions remain tracked even before their durable turn exists. */
const claimedExecutionSessions = new Map<string, string>();
/** Click/start deduplication for approved plan execution. */
const dispatchingApprovedExecutions = new Set<string>();
const startedApprovedExecutions = new Set<string>();
const finishedApprovedExecutions = new Set<string>();
const pendingExecutionFinishes = new Map<
  string,
  { status: PlanExecutionFinishStatus; errorCode?: string }
>();
const inFlightExecutionFinishes = new Set<string>();
/** sessionId → scheduled task_run id awaiting completion. */
const scheduledRunsBySession = new Map<string, string>();
/** Preserve tool metadata until the result is persisted at tool_end. Subagent
 * calls also carry their attribution, which is what lets a permission request
 * name the delegate that asked (ADR 0062). */
const activeToolCalls = new Map<
  string,
  {
    toolName: string;
    args: unknown;
    createdAt: string;
    turnId?: string;
    parentToolCallId?: string;
    agentName?: string;
  }
>();

const sessionCoordination = createSessionCoordination({
  activeTurns,
  getMainWindow,
  getViewingSessionId: () => mainState.notificationViewingSessionId,
  /**
   * Plugin surfaces follow turn starts from here, so a selected session that
   * begins running is reported with the durable turn id instead of being
   * inferred from the previous turn's end.
   */
  onTurnStarted: (sessionId: string, turnId: string) => {
    pluginServices.pluginSession.noteTurnStarted(sessionId, turnId);
    // A new turn owns the composer now, so a suggestion about the previous one
    // stops being shown and stops being showable (ADR 0333).
    pluginServices.composerSuggestion.noteTurnStarted(sessionId, turnId);
    // The workbench is a widget capability now: nothing in the client starts it
    // on its own. An interpreter plus a loopback listener that appear because a
    // turn began - before the user asked for the workbench - is exactly the shape
    // behavioural AV engines score as a dropped payload.
  },
});
const {
  activeTurnUsages,
  acquireSessionOperation,
  addActiveTurnUsage,
  activeToolCallKey,
  planSubmissionTurnKey,
  recordTurnStart,
  lockAbortReason,
  isTurnDispatchable,
  isSessionBusy,
  isAnySessionBusy,
  isStaleTerminalEvent,
} = sessionCoordination;

/**
 * Applies a close-behavior choice. The tray icon is owned by D216 and stays
 * resident on every platform, so switching to "quit" must not destroy it —
 * minimize-to-tray still needs it to bring the window back.
 */
let runtimeLifecycle: ReturnType<typeof createRuntimeLifecycle> | null = null;
const superviseRestart = (kind: "host" | "sidecar"): Promise<void> => {
  if (!runtimeLifecycle) {
    return Promise.reject(new Error("runtime lifecycle is not initialized"));
  }
  return runtimeLifecycle.superviseRestart(kind);
};

const planUiProbe = createPlanUiProbe({
  getHost,
  getSidecar,
  logger,
});

let emitAgentEvent: (envelope: AgentEventEnvelope) => void = () => undefined;

const sessionCollaboration = createSessionCollaborationService({
  getHost,
  getSidecar,
  getBridge: () => mainState.agentHostBridge,
  getActiveTurn: (sessionId) => activeTurns.get(sessionId),
  flushTranscript: async () => {
    await persistenceOutbox.flush(getHost);
    return persistenceOutbox.size() === 0;
  },
  isPluginLoaded: (pluginId) => plugins.listLoaded().some((plugin) => plugin.manifest.id === pluginId),
  isQuitting: () => mainState.quitting,
  onChanged: () => sendToRenderer(IPC.event.sessionsChanged, { reason: "session.collaboration" }),
  log: (message, data) => logger.app("runtime", "warn", message, { data }),
});

const modeServices = createModeServices({
  getHost,
  getAgentHostBridge: () => mainState.agentHostBridge,
  getSidecar,
  sendToRenderer,
  logger,
  isQuitting: () => mainState.quitting,
});

const planRuntime = createPlanRuntime({
  runtimeState,
  planState: planRuntimeState,
  logger,
  sendToRenderer,
  coordination: sessionCoordination,
  scheduledRunsBySession,
  activeToolCalls,
  planSubmissionTurnIds,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  approvedExecutionTurns,
  startedApprovedExecutions,
  finishedApprovedExecutions,
  dispatchingApprovedExecutions,
  inFlightExecutionFinishes,
  pendingExecutionFinishes,
  announceTurnEnded,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
  acquireSessionOperation,
  resolveAgentRuntimeLaunch,
  isQuitting: () => mainState.quitting,
  onTurnSettled: sessionCollaboration.settle,
  onTurnEnded: (sessionId, turnId, end) => modeServices.runs.settleTurn(sessionId, turnId, end),
  /**
   * A scheduled run settled. The supervisor hears it and decides whether the failure
   * is work; a person's own schedule failing is reported, never dispatched directly.
   */
  onScheduledRunFinished: (finished) => superAgentBridge.reportScheduledRun(finished),
});
const {
  finishTurn,
  finishApprovedExecution,
  dispatchApprovedPlan,
  drainApprovedPlanExecutions,
  dispatchExecutionForProposal,
} = planRuntime;

// Post-turn memory extraction is gone (ADR 0378): the agent writes its own
// entry-list memory through the `memory` tool, the way Hermes does. Keeping a
// second, model-driven extraction pass meant two stores, only one of which the
// prompt ever read — and a model call on every tool-using turn.


const eventPersistence = createEventPersistence({
  runtimeState,
  steeringReplies,
  completionNoticeTurns,
  activeTurns,
  activeToolCalls,
  activeToolCallKey,
  approvedExecutionIdsBySession,
  approvedExecutionTurns,
  pendingExecutionFinishes,
  planSubmissionTurnIds,
  planSubmissionTurnKey,
  inflightCheckpointer,
  persistenceOutbox,
  addActiveTurnUsage,
  logger,
  finishTurn,
  isStaleTerminalEvent,
  transcriptRewrite: sessionCoordination,
  finishApprovedExecution,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
});
const { persistAgentEvent } = eventPersistence;

/**
 * A review that changed the library says so.
 *
 * The fork's writes are ordinary tool calls, on a run the transcript never shows, so
 * a toast is the only way the pass becomes visible. A review that found nothing stays
 * silent: that is the normal answer, and only the log needs it.
 */
function announceSkillReview(envelope: AgentEventEnvelope): void {
  if (envelope.event.type !== "skill_review") return;
  const event = envelope.event;
  if (event.outcome !== "applied" || !event.actions?.length) return;
  // Main has no react-i18next instance; the catalogs are the supported path here
  // (same as the application menu).
  const dict = catalogs[resolveLocale(mainState.updaterLocale)] as unknown as {
    settings?: Record<string, string>;
  };
  const notice = (dict.settings?.skillReviewNotice ?? "Self-improvement review: {{detail}}").replace(
    "{{detail}}",
    event.actions.join(" · "),
  );
  sendToRenderer(IPC.event.toast, { message: notice });
}

/**
 * The supervisor started work, so say so once (ADR 0435).
 *
 * Its decisions otherwise live in the runtime log. A person who turned the
 * setting on is entitled to see that it acted and what it acted on; a batch that
 * only ignored or recorded stays silent, because that is the normal answer.
 */
/** The supervisor's persistence failures are diagnostics, not user-facing errors. */
const supervisorStateLog = (
  level: "info" | "warn",
  message: string,
  extra?: Record<string, unknown>,
): void => logger.app("runtime", level, message, extra);

function announceSupervisorDecision(summary: SuperAgentDecisionSummary): void {
  const dict = catalogs[resolveLocale(mainState.updaterLocale)] as unknown as {
    settings?: Record<string, string>;
  };
  const notice = (
    dict.settings?.supervisorStarted ?? "Supervisor started work: {{detail}}"
  ).replace("{{detail}}", summary.workers.join(" · "));
  sendToRenderer(IPC.event.toast, { message: notice });
}

const sidecarRuntime = createSidecarRuntime({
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
  isQuitting: () => mainState.quitting,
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
  // Runtime consumers honor the inline-visualization switch; the Skills page
  // keeps reading the raw host state above.
  disabledBuiltinSkills: runtimeDisabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  resourcesPath: process.resourcesPath ?? "",
});

// The Super Agent bridge: the TS-side event source for the in-process local
// router (ADR 0417, Route A). Declared before `emitAgentEvent` is assigned
// because that closure references it, and before the sidecar exists because it
// must observe turns from the start; it stays a no-op until `configure()` runs
// once the sidecar is up (see `afterSidecarReady` below).
const superAgentBridge = createSuperAgentBridge({
  calls: {
    configureSuperAgent: sidecarRuntime.configureSuperAgent,
    submitSuperAgentTrigger: sidecarRuntime.submitSuperAgentTrigger,
    pumpSuperAgent: sidecarRuntime.pumpSuperAgent,
    warmupSuperAgent: sidecarRuntime.warmupSuperAgent,
    // P2: the dock's two calls. Without these the bridge answers an empty list and
    // refuses every stop, which reads as "no work" rather than "not wired".
    listSuperAgentItems: sidecarRuntime.listSuperAgentItems,
    stopSuperAgentItem: sidecarRuntime.stopSuperAgentItem,
    // P4: a policy change reaches the running supervisor without replacing it.
    setSuperAgentPolicy: sidecarRuntime.setSuperAgentPolicy,
    // P5: the watchdog's one call, driven by the scheduled runner's clock.
    runSupervisorWatchdog: sidecarRuntime.runSupervisorWatchdog,
  },
  // The router session is named here, once, so the snapshot the bridge restores and
  // the row host-core stores can never address different sessions (ADR 0436).
  sessionId: SUPERVISOR_ROUTER_SESSION,
  // `off` until the stored setting says otherwise (ADR 0435): the bridge is
  // built before the host can answer for settings, and a supervisor nobody asked
  // for must not spend a token in the meantime.
  onDecision: (summary) => announceSupervisorDecision(summary),
  // Persistence (ADR 0436): host-core owns the row, the kernel exports the
  // document, and this process is the seam between them.
  readState: () =>
    readSupervisorState(getHost(), SUPERVISOR_ROUTER_SESSION, supervisorStateLog),
  writeState: async (state) => {
    await writeSupervisorState(getHost(), SUPERVISOR_ROUTER_SESSION, state, supervisorStateLog);
  },
  snapshot: () => sidecarRuntime.snapshotSuperAgent({ sessionId: SUPERVISOR_ROUTER_SESSION }),
  log: (level, message, extra) => logger.app("runtime", level, message, extra),
});

/**
 * The app's own events for the supervisor: a background command that ended is work
 * a person started, and the one thing the machine knows about it that nobody
 * typed. The feed re-reads the registry on each change and reports only the rows
 * that reached a terminal state since the last look.
 */
const backgroundTaskFeed = createBackgroundTaskFeed({
  list: async () => {
    const host = getHost();
    if (!host) return { tasks: [] };
    return host.call("backgroundTasks.list");
  },
  report: (task) => superAgentBridge.reportTaskFinished(task),
  log: (message, extra) => logger.app("runtime", "warn", message, extra),
});

/**
 * Apply the stored supervisor mode, once the host can answer for settings.
 *
 * A missing host or a failed read leaves the bridge where it is (`off`), which
 * is the same place an installation that never chose a mode ends up.
 */
async function applySupervisorMode(): Promise<void> {
  const host = getHost();
  if (!host) {
    // The mode is read once the host can answer. Without it the bridge stays
    // `off`, which is the safe state — but say so, because a supervisor that
    // silently never starts is the failure this setting exists to end.
    logger.app("runtime", "warn", "supervisor mode not read: host unavailable");
    return;
  }
  const settings = (await host.call("settings.get").catch(() => null)) as {
    supervisor?: unknown;
    supervisorRules?: unknown;
    supervisorActors?: unknown;
    supervisorMaxWorkers?: unknown;
  } | null;
  await superAgentBridge.applyPolicy(
    resolveSupervisorMode(settings?.supervisor),
    supervisorPolicySettings(settings),
  );
}

emitAgentEvent = (envelope: AgentEventEnvelope) => {
  announceSkillReview(envelope);
  // The router only reads what is already on the wire: a tool call, a reply, a
  // failure, a closed turn. Observing here means no separate subscription and
  // no second copy of the event stream.
  smartRouting.observeEvent(envelope);
  sidecarRuntime.emitAgentEvent(envelope);
  // The Super Agent router observes the same stream (no second subscription).
  // It is a no-op until configured at startup, and only acts on `turn_end`.
  superAgentBridge.observe(envelope);
};
const { startSidecar } = sidecarRuntime;

const { startHost } = createHostRuntime({
  onBackgroundTasksChanged: () => {
    void backgroundTaskFeed.refresh();
  },
  // A workflow step that failed is the app's own reason to act; the other states are
  // progress the supervisor does not need.
  onWorkflowStep: (fact) => superAgentBridge.reportWorkflowStep(fact),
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
  settleModeReturn: (sessionId, run) => modeServices.runs.settleReturn(sessionId, run),
  emitAgentEvent,
  togglePluginLauncher,
  finishTurn,
  isTurnDispatchable,
  finishApprovedExecution,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  importLegacyScheduled,
  superviseRestart,
  isQuitting: () => mainState.quitting,
  ensureSystemProxyRelay,
});

runtimeLifecycle = createRuntimeLifecycle({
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
  isQuitting: () => mainState.quitting,
  getDisplayLocale: () => applicationAppearanceState.updaterLocale,
  afterSidecarReady: () => {
    // The router session only needs configuring once the sidecar is live, and
    // the mode comes from settings, which the host answers for. Applying it is
    // idempotent and swallows its own errors, so this is safe on every (re)start.
    void applySupervisorMode();
    void superAgentBridge.warmup();
  },
});
const { bootHostStatus, bootBackends } = runtimeLifecycle;


/**
 * Installed applications for the plugin launcher.
 *
 * The scanning adapter needs real filesystem and Electron access, whose wiring
 * is asynchronous, while IPC registration is synchronous. This handle awaits
 * that wiring on first use, warms the first scan in the background so the first
 * `Alt+Space` already has application tiles, and reports "still scanning" until
 * it exists (docs/spec/07-plugins/18-plugin-launcher.md §4).
 */
let localAppsCatalog: LocalAppCatalog | null = null;
const localAppsReady = createDefaultLocalAppDeps().then((deps) => {
  const catalog = createLocalAppCatalog(deps);
  localAppsCatalog = catalog;
  void catalog.refresh().catch(() => undefined);
  return catalog;
});
const localApps: LocalAppCatalog = {
  list: async () => (await localAppsReady).list(),
  refresh: async () => (await localAppsReady).refresh(),
  launch: async (appId) => (await localAppsReady).launch(appId),
  isScanning: () => localAppsCatalog?.isScanning() ?? true,
  diagnostics: () => localAppsCatalog?.diagnostics() ?? [],
};

function registerIpc() {
  return registerIpcHandlers({
    modeServices,
    restartForStorage: () => {
      shutdownState.quitConfirmed = true;
      app.relaunch({ args: [...process.argv.slice(1).filter((arg) => arg !== "--pi-managed-storage"), "--pi-managed-storage"] });
      app.quit();
    },
    traySessions: applicationLifecycle!.traySessions,
    taskbarUnreadBadge: applicationLifecycle!.taskbarUnreadBadge,
    ipcMain,
    startupResume,
    getMainWindow,
    getHost,
    inAppProviders,
    getSidecar,
    getAgentHostBridge: () => mainState.agentHostBridge,
    getSuperAgentBridge: () => superAgentBridge,
    getBackendRouter: () => startupState.backendRouter,
    getNotificationViewingSessionId: () => mainState.notificationViewingSessionId,
    setNotificationViewingSessionId: (sessionId: string | null) => {
      mainState.notificationViewingSessionId = sessionId;
    },
    /** The shell reports the session on screen; plugin surfaces read it. */
    setActivePluginSession: (next) => pluginServices.pluginSession.setActiveSession(next),
    /** The shell answers a composer suggestion through the same invoke list. */
    settleComposerSuggestion: (answer: ComposerSuggestionAnswer) =>
      pluginServices.composerSuggestion.settle(answer),
    // The language-server pool is this module's to dispose: a deleted session
    // takes its servers with it, and the IPC layer only forwards the call.
    disposeSessionResources: shutdownLspSessions,
    getPluginLauncherWindow: () => mainState.pluginLauncherWindow,
    autotest: {
      service: autotestService,
      view: autotestWorkbenchView,
      openWindow: openAutotestWorkbenchWindow,
    },
    togglePluginLauncher,
    /** Same delivery path as the application menu, so readiness and focus are
     * handled once instead of by the launcher IPC. */
    openPluginMarket: () => dispatchApplicationMenuCommand("openPluginMarket"),
    safeOpenExternal,
    updater,
    dataDir,
    activeTurns,
    completionNoticeTurns,
    isTurnDispatchable,
    sessionProjects,
    persistenceOutbox,
    logger,
    plugins,
    localApps,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    beginTranscriptRewrite: eventPersistence.beginTranscriptRewrite,
    forgetTranscriptRewriteHistory: sessionCoordination.forgetTranscriptRewriteHistory,
    recordTurnStart,
    stripWinLongPrefix,
    normalizeSettings,
    validateSettingsWrite,
    testNetworkProxy,
    applyNetworkProxyFromAppSettings,
    currentNetworkProxy,
    applyApplicationMenuSettings,
    applyDeveloperMode,
    applyPreventScreenSleep,
    applyKeepAwakeWhileRunning,
    applySupervisorSetting: (
      settings: {
        supervisor?: unknown;
        supervisorRules?: unknown;
        supervisorActors?: unknown;
        supervisorMaxWorkers?: unknown;
      } | null,
    ) =>
      void superAgentBridge.applyPolicy(
        resolveSupervisorMode(settings?.supervisor),
        supervisorPolicySettings(settings),
      ),
    resolveEffectiveCommandShell,
    modelsDevCatalog,
    vendorOAuth,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    agentExtensions,
    activeUserSkills,
    pluginActiveInProject,
    getWorkPanelReservationWidth: () => mainState.requestedWorkPanelReservation,
    setWorkPanelReservationWidth: (width: number) => {
      mainState.requestedWorkPanelReservation = width;
    },
    setWorkPanelReservation: (state: WorkPanelReservationState) => {
      mainState.workPanelReservation = state;
    },
    getWorkPanelChatWidthSetter: () => mainState.setWorkPanelChatWidthForWindow,
    applyCloseBehavior,
    getCloseBehavior: () => mainState.closeBehavior,
    isMacosWindowTranslucent: () => mainState.macosWindowTranslucency,
    markMenuRendererReady,
    markLifecycleDialogRendererReady,
    respondLifecycleDialog,
    executeNativeMenuAction,
    scheduledRunsBySession,
    isQuitting: () => mainState.quitting,
    isDevelopmentBuild,
    browserHost,
    clipboardHistory,
    recordPastedClipboardFiles,
    currentWorkspacePath,
    setCurrentWorkspacePath,
    withGitBranch,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    userMcp,
    mcpOAuth,
    refreshUserMcp,
    describeError,
    activeUserSubagentDocuments,
    runtimeDisabledBuiltinSkills,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale: () => mainState.updaterLocale,
    getPluginPanelTheme: () => mainState.pluginPanelTheme,
    isDeveloperMode: () => mainState.developerMode,
    sendToRenderer,
  });
}

// Default hardening for every web contents Electron creates, applied before
// the owning surface can wire its own handlers (which replace these). A new
// window that forgets to set a window-open handler therefore denies popups
// and cannot attach a <webview> instead of inheriting Chromium's defaults.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
});


// Visualization frames get no permission at all (ADR gen-ui-inline-visualization);
// every other requester keeps the platform default. The microphone feature that
// used to own this handler is gone (ADR 0399), the gen-UI denial is not.
void app.whenReady().then(() => {
  installGenUiPermissionHandlers({ targetSession: session.defaultSession });
  // Starts with the app, not with a window: a run that dies while its window is
  // hidden must still leave the last sample behind.
  healthSampler.start();
});

// Autotest 服务：独立进程跑 uvicorn，只监听 loopback。启动成功后把端口写进
// `<dataDir>/autotest/runtime.json`；sidecar 内的扩展工具读该文件直连，不
// 经 main 转发，也没有 MCP/工具网关这一层。
//
// It is started lazily (`ensureStarted`) rather than at `whenReady`: an idle
// launch must not spawn an interpreter or open a listener, because that shape
// (unsigned host → interpreter → loopback port, before any user action) is what
// behavioural AV engines score as a dropped payload.
const autotestService = new AutotestService({
  dataDir,
  resourcesPath: process.resourcesPath,
  log: (message) => logger.app("runtime", "info", `[autotest] ${message}`),
});
app.once("will-quit", () => void autotestService.stop());

/**
 * Hoisted on purpose: the first turn starts the workbench long before this line
 * runs, and a `function` declaration keeps that reference legal without moving
 * the service construction above the session wiring it depends on.
 */
// The in-app gateways hold loopback ports; a quit that leaves them listening
// would make the next launch look like a port conflict.
app.once("will-quit", () => void inAppProviders.stop());

// 工作台 → 主窗口的「加入上下文」。校验在这里做，真正的插入交给 renderer：
// composer 的草稿只存在于渲染层，main 不去猜它长什么样。
ipcMain.handle(IPC.invoke.autotestInsertContext, (event, raw: unknown) => {
  const mainWebContents = mainState.mainWindow?.webContents;
  // 主窗口自己不需要这条通道；挡掉它，等于只给工作台窗口留了这个出口。
  if (mainWebContents && event.sender === mainWebContents) {
    return { ok: false, error: "FORBIDDEN" };
  }
  const normalized = normalizeContextText(raw);
  if (!normalized.ok) return { ok: false, error: normalized.error };
  if (!mainWebContents || mainState.mainWindow?.isDestroyed()) {
    return { ok: false, error: "NO_WINDOW" };
  }
  sendToRenderer(IPC.event.autotestContextInsert, { text: normalized.text });
  return { ok: true };
});

// 独立工作台窗口：菜单项通过 registerAutotestWorkbenchOpener 触发。页面由本机
// FastAPI 托管（同源，无 CORS），窗口只加载 loopback 地址，不挂 preload。
let autotestWindow: AutotestWindowLike | null = null;
// 同一时刻只允许一个「不可用」提示；重试期间不再叠对话框。
let autotestPromptOpen = false;

function autotestCatalog(): (typeof catalogs)[keyof typeof catalogs]["autotest"] {
  return catalogs[resolveLocale(app.getLocale())].autotest;
}

function focusOrCreateAutotestWindow(url: string): void {
  if (autotestWindow && !(autotestWindow.isDestroyed?.() ?? false)) {
    autotestWindow.focus?.();
    return;
  }
  const title = catalogs[resolveLocale(app.getLocale())].menu.autotestWorkbench;
  const created = createAutotestWindow({
    url,
    title,
    // 工作台是外部页面，只有这份最小 preload 把「一段文本进输入框」交出去。
    preload: join(getModuleDirectory(import.meta.url), "../preload/autotest.cjs"),
    createWindow: (options) => {
      const window = new BrowserWindow(options);
      // 窗口以 show:false 创建，加载完成再显示，避免白屏闪一下。
      window.once("ready-to-show", () => window.show());
      return window;
    },
    log: (message) => logger.app("runtime", "warn", `[autotest] ${message}`),
  });
  created.on("closed", () => {
    autotestWindow = null;
  });
  autotestWindow = created;
}

/**
 * 服务没 ready 时给出可操作的提示，而不是只写日志。用户点「重试启动」就重启一次
 * 服务；重启后仍不就绪会带着失败原因再提示一次，由用户决定继续还是放弃。
 */
async function promptAutotestUnavailable(snapshot: { status: string; error: string }): Promise<void> {
  if (autotestPromptOpen) return;
  autotestPromptOpen = true;
  try {
    await recoverAutotestWorkbench(
      {
        showMessageBox: (options) => {
          const parent = getMainWindow();
          return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
        },
        state: () => autotestService.state(),
        restart: () => autotestService.restart(),
        onReady: () => {
          const url = autotestWorkbenchUrl(autotestService.state().port);
          if (url) focusOrCreateAutotestWindow(url);
          else logger.app("runtime", "warn", "[autotest] service is ready but the port is unusable");
        },
        log: (message) => logger.app("runtime", "warn", `[autotest] ${message}`),
      },
      autotestCatalog(),
      snapshot,
    );
  } finally {
    autotestPromptOpen = false;
  }
}

/**
 * Open the detached workbench window.
 *
 * Shared by the application menu and by the AutoTest surface's "open in its own
 * window" action — one path, so both report an unavailable service the same way.
 */
function openAutotestWorkbenchWindow(): void {
  const snapshot = autotestService.state();
  const url = autotestWorkbenchUrl(snapshot.port);
  if (snapshot.status === "ready" && url) {
    focusOrCreateAutotestWindow(url);
    return;
  }
  // Opening the workbench is itself the first use: bring the service up instead
  // of reporting it unavailable, then focus the window once the port is known.
  if (snapshot.status === "stopped") {
    void autotestService.ensureStarted().then(() => {
      const started = autotestService.state();
      const readyUrl = autotestWorkbenchUrl(started.port);
      if (started.status === "ready" && readyUrl) focusOrCreateAutotestWindow(readyUrl);
      else void promptAutotestUnavailable(started);
    });
    return;
  }
  logger.app(
    "runtime",
    "warn",
    `[autotest] workbench unavailable: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ""}`,
  );
  void promptAutotestUnavailable(snapshot);
}

registerAutotestWorkbenchOpener(openAutotestWorkbenchWindow);

/*
 * The AutoTest *surface* shows the same page composited inside the main window
 * instead of in a window of its own (ADR 0410). The module owns one view and its
 * lifecycle; the renderer only measures the pane and says when to show it, since
 * a `WebContentsView` always paints above renderer content.
 */
const autotestWorkbenchView = new AutotestWorkbenchView({
  addView: (view) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) return;
    window.contentView.addChildView(view as unknown as WebContentsView);
  },
  removeView: (view) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) return;
    window.contentView.removeChildView(view as unknown as WebContentsView);
  },
  zoomFactor: () => {
    const window = getMainWindow();
    return window && !window.isDestroyed() ? window.webContents.getZoomFactor() : 1;
  },
  createView: () =>
    new WebContentsView({
      webPreferences: {
        // The page is the local FastAPI service, not our renderer: no Node, no
        // webview, and only the minimal preload that hands a text snippet over.
        preload: join(getModuleDirectory(import.meta.url), "../preload/autotest.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    }) as unknown as WorkbenchViewLike,
  log: (message) => logger.app("runtime", "warn", `[autotest] ${message}`),
});
app.once("will-quit", () => autotestWorkbenchView.reload());

registerApplicationStartup({
  hasSingleInstanceLock,
  isInstanceLeader,
  state: startupState,
  dataDir,
  logger,
  updater,
  modelsDevCatalog,
  plugins,
  isSessionBusy,
  isAnySessionBusy,
  runSupervisorWatchdog: () => superAgentBridge.watchdogTick(),
  getHost,
  getMainWindow,
  sendToRenderer,
  applyDevelopmentBranding,
  createTray,
  dispatchApplicationMenuCommand,
  dispatchNativeMenuAction,
  prewarmPluginLauncher,
  registerIpc,
  bootBackends,
  startInAppProviders: () => inAppProviders.start(),
  planUiProbe,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
  ensureWindow,
  bootHostStatus,
  flushPendingApplicationMenuCommands,
  invokeSessionCollaboration: sessionCollaboration.invoke,
  onSessionQueueChange: () => {
    void sessionCollaboration.drain().catch((error: unknown) => {
      logger.app("runtime", "warn", "session callback drain failed", { data: String(error) });
    });
  },
});

// Sampling starts with the process: a crash an hour in must still leave the
// turns that were live a moment before it.
startupResume.start();
registerShutdownHandlers({
  hasSingleInstanceLock,
  state: shutdownState,
  getHost,
  getSidecar,
  getMcpControl: () => mainState.mcpControl,
  activeTurns,
  startupResume,
  persistenceOutbox,
  inflightCheckpointer,
  flushEventPersistence: eventPersistence.flush,
  flushSmartRouting: smartRouting.flush,
  pluginPanels,
  plugins,
  userMcp,
  mcpOAuth,
  browserHost,
  pluginViews,
  lspServers: { dispose: disposeLspServers },
  composerSuggestion: pluginServices.composerSuggestion,
  updater,
  logger,
  confirmQuitDialog,
  disposePowerSaveBlockers,
  disposeSystemProxyRelay,
});

registerApplicationActivation({
  restoreMainWindow,
  isQuitting: () => mainState.quitting,
  isApplicationBooted: () => applicationLifecycleState.applicationBooted,
  hasVisibleWindow,
});
