import { dirname } from "node:path";
import { app, BrowserWindow, crashReporter, Menu, safeStorage } from "electron";
import { createScheduledRunner } from "../runtime/scheduled-runner";
import { createCuratorMaintenance } from "../runtime/curator-runner";
import { onConfirmedQuit } from "./confirmed-quit";
import {
  APP_NAME,
  APP_VERSION,
  ErrorCodes,
  IPC,
  type AppMenuCommand,
  type CloseBehavior,
  type KeybindingOverrides,
  type NativeMenuAction,
} from "@pi-workspace/shared";
import { showStartupSplashOnce } from "../startup-splash";
import { installApplicationMenu } from "../application-menu";
import { installGenUiProtocol } from "../gen-ui-protocol";
import { installPluginAssetProtocol } from "../plugin-asset-protocol";
import { installPluginRendererProtocol } from "../plugin-renderer-protocol";
import { registerPluginSchemes } from "../plugin-schemes";
import {
  resolveStartupAnimation,
  type ResolvedStartupAnimation,
} from "../startup-animation";
import { installStartupAnimationProtocol } from "../startup-animation-protocol";
import { applyNetworkProxyFromAppSettings } from "../network-proxy";
import { readCloseBehavior, readStartupAnimationPreferences } from "../window-preferences";
import { createAgentHostBridge, type AgentHostBridge } from "../agent-host-bridge";
import { createBackendRouter, type BackendRouter } from "../remote/backend-router";
import { createRemoteHostsBoot, setActiveRemoteHostsBoot } from "./remote-hosts";
import {
  createMcpControlController,
  McpControlServer,
  mcpControlRendererEvent,
  type McpControlController,
  type McpControlInvokeInput,
} from "../mcp-control";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { AppUpdaterController } from "../updater";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import { runSessionListProbe } from "../session-list-probe";
import { checkCrashReporterHealth, ensureCrashDumpsDirectory, reportPreviousCrashDumps } from "../crash-report.js";

type IpcInvoker = (
  channel: string,
  args?: readonly unknown[],
) => Promise<unknown>;

/**
 * The remote-host modules pass their log `data` as a structured object (e.g.
 * `{hostKey, error}`); a bare `String(data)` prints `[object Object]` and
 * loses the context. Errors keep their `String(error)` shape ("Error: ..."),
 * plain strings pass through, everything else JSON-stringifies.
 */
function formatRemoteLogData(data: unknown): string | undefined {
  if (data === undefined) return undefined;
  if (typeof data === "string") return data;
  if (data instanceof Error) return String(data);
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

export type StartupState = {
  applicationBooted: boolean;
  closeBehavior: CloseBehavior;
  /**
   * Boot animation this launch resolved, which the `pi-startup:` handler reads
   * per request. Null — the default and every failure — keeps the brand splash.
   */
  startupAnimation: ResolvedStartupAnimation | null;
  agentHostBridge: AgentHostBridge | null;
  backendRouter: BackendRouter | null;
  desktopControl: McpControlController | null;
  mcpControl: McpControlServer | null;
};

export type StartupDependencies = {
  hasSingleInstanceLock: boolean;
  /**
   * Whether this process owns the installation-wide resources: the tray, the
   * global accelerators (registered in the launcher), the scheduled-task poll
   * and the update check. Several windows can share one data directory, but
   * these may exist once per machine.
   */
  isInstanceLeader: () => boolean;
  state: StartupState;
  dataDir: string;
  logger: Logger;
  updater: AppUpdaterController;
  modelsDevCatalog: ModelsDevCatalog;
  plugins: PluginRuntime;
  /**
   * Shared busy check from `runtime/session-coordination.ts`. The queue must
   * stay held while a turn's announcement is still running, so this cannot be
   * be derived from the startup state alone.
   */
  isSessionBusy: (sessionId: string) => boolean;
  /**
   * Whether any session is running a turn (or still finishing one). Unattended
   * work — the automatic curation pass — waits for an idle app, and it has no
   * session id to hand `isSessionBusy`.
   */
  isAnySessionBusy: () => boolean;
  /**
   * One watchdog pass over the supervisor's workers (ADR 0440). It rides the same
   * 30-second poll as the curator, so the app has one clock rather than two.
   */
  runSupervisorWatchdog: () => Promise<boolean>;
  getHost: () => HostProcess | null;
  getMainWindow: () => BrowserWindow | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  applyDevelopmentBranding: () => void;
  createTray: () => void;
  dispatchApplicationMenuCommand: (command: AppMenuCommand) => void;
  dispatchNativeMenuAction: (action: NativeMenuAction) => void;
  prewarmPluginLauncher: () => void;
  registerIpc: () => IpcInvoker;
  bootBackends: () => Promise<void>;
  /**
   * Bring up the in-app model providers (`electron/main/providers`). Called
   * after the host answers; failures are that provider's, never the app's.
   */
  startInAppProviders: () => Promise<void>;
  planUiProbe: { install: () => void };
  applyApplicationMenuSettings: (settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
    fontScale?: unknown;
  } | null) => void;
  applyDeveloperMode: (settings?: { developerMode?: unknown } | null) => void;
  applyMacosWindowTranslucency: (
    settings?: { macosWindowTranslucency?: unknown } | null,
  ) => void;
  applyPreventScreenSleep: (settings?: { preventScreenSleep?: unknown } | null) => void;
  applyKeepAwakeWhileRunning: (settings?: { keepAwakeWhileRunning?: unknown } | null) => void;
  applyPluginLauncherShortcut: (keybindings?: KeybindingOverrides) => void;
  applyToggleWindowShortcut: (keybindings?: KeybindingOverrides) => void;
  ensureWindow: () => Promise<boolean>;
  bootHostStatus: (bootError: unknown) => unknown;
  flushPendingApplicationMenuCommands: () => void;
  getSidecar?: () => unknown;
  invokeSessionCollaboration?: (input: McpControlInvokeInput) => Promise<unknown>;
  onSessionQueueChange?: () => void;
};

/**
 * Register the Electron-ready boot sequence. The sequence remains deliberately
 * ordered here, while its mutable process resources are supplied by the main
 * composition root through `StartupState` and dependency callbacks.
 */
export function registerApplicationStartup(deps: StartupDependencies): void {
  // Electron only accepts scheme privileges before the app is ready, and this
  // runs from the composition root, before the `whenReady` promise can settle.
  registerPluginSchemes();
  // Crashpad ships with Electron, so the reporter needs no native dependency.
  // Dumps stay local (`uploadToServer: false`) under the installation data
  // directory so a `PI_DESKTOP_DATA_DIR` profile does not share them. Started
  // before `ready`, so no crash can happen ahead of the handler. A failure
  // here is a warning: it never blocks boot.
  let crashReporterStarted = false;
  let crashDumpsDirectory = "";
  try {
    crashDumpsDirectory = ensureCrashDumpsDirectory(deps.dataDir);
    app.setPath("crashDumps", crashDumpsDirectory);
    crashReporter.start({ uploadToServer: false, productName: APP_NAME });
    crashReporterStarted = true;
  } catch (error) {
    deps.logger.app("diagnostics", "warn", "crash reporter failed to start", {
      event: "crashReporterStartFailed",
      data: String(error),
    });
  }
  // Knowing the reporter started is not the same as knowing it can catch anything:
  // the handler is a separate executable on Windows and the dumps directory has to
  // be writable. When either is missing the next unexplained death reads as
  // `killed` with no dump, which is the report nobody can answer — so this says so
  // once per boot instead.
  {
    const health = checkCrashReporterHealth({
      crashDumpsDirectory: crashDumpsDirectory || ensureCrashDumpsDirectory(deps.dataDir),
      executableDirectory: dirname(process.execPath),
      started: crashReporterStarted,
    });
    if (health.ok) {
      deps.logger.app("diagnostics", "info", "crash reporter ready", {
        event: "crashReporterReady",
        data: { dumps: crashDumpsDirectory },
      });
    } else {
      deps.logger.app("diagnostics", "warn", "crash reporter cannot capture a crash", {
        event: "crashReporterUnavailable",
        data: { problems: health.problems, dumps: crashDumpsDirectory },
      });
    }
  }


  void app.whenReady().then(async () => {
    const {
      hasSingleInstanceLock,
      isInstanceLeader,
      state,
      dataDir,
      logger,
      updater,
      modelsDevCatalog,
      plugins,
      isSessionBusy,
      isAnySessionBusy,
      runSupervisorWatchdog,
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
      startInAppProviders,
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
    } = deps;

    // A launch that lost the single-instance lock is already quitting. Never
    // create a window, a tray, or a child process on top of the running app.
    if (!hasSingleInstanceLock) return;
    applyDevelopmentBranding();
    // Before anything that awaits: the boot animation preference, the backend
    // boot and the first window all take time, and until the shell paints this is
    // the only thing on screen. Created here so a double-click is answered with
    // the app's own mark instead of a desktop that looks untouched.
    // Idempotent: `entry.ts` already put the mark up the moment Electron was
    // ready, before this composition root was even imported. Asking for it again
    // returns that same surface; if the entry point was skipped (a test harness,
    // a direct `index` launch) this creates it here.
    const splash = showStartupSplashOnce({
      title: APP_NAME,
      log: (message, data) => logger.app("lifecycle", "info", message, { data }),
    });
    // Both the development and the packaged path create the shell window; the
    // splash goes away when that window is actually on screen, not when it is
    // merely constructed.
    const attachSplashToShell = () => {
      const shell = getMainWindow();
      if (shell) splash.attachShell(shell);
    };
    app.once("will-quit", () => splash.close());

    // A Chromium-process crash from a previous run left a minidump, and nothing
    // else would ever mention it. Report one durable line per new dump set,
    // classified by process type, then advance the marker. Reporting is
    // diagnostics: a failure warns and is dropped rather than holding up the
    // first window.
    reportPreviousCrashDumps({
      dataDir,
      crashDumpsDirectory: app.getPath("crashDumps"),
      logger,
    });

    // Serve declared theme assets before the renderer can ask for one; the
    // scheme itself was reserved in `registerApplicationStartup`.
    installPluginAssetProtocol((pluginId, assetPath) =>
      plugins.resolveThemeAsset(pluginId, assetPath),
    );
    // Serve renderer entry modules the same way — the current load of a
    // plugin that declared `manifest.renderer` and holds `renderer.extension`.
    installPluginRendererProtocol((pluginId, generation, requestPath) =>
      plugins.resolveRendererSource(pluginId, generation, requestPath),
    );
    installGenUiProtocol({ getHost });
    // The animation itself is resolved later, once settings are readable; the
    // handler is installed here so it is already in place when the first
    // window's `<video>` asks for the bytes.
    installStartupAnimationProtocol(() => state.startupAnimation);
    // Load the close-behavior preference before the first window exists: the
    // close handler reads `closeBehavior` synchronously, and a window created
    // while it still held the "ask" default would prompt a user who already
    // chose.
    const storedBehavior = readCloseBehavior(dataDir);
    if (storedBehavior) state.closeBehavior = storedBehavior;
    // One instance owns the machine-wide surface. A second window is still a
    // full window — its own host, sessions and plugins — but it does not add a
    // second tray icon, and the leader's tray keeps activating the leader.
    const leader = isInstanceLeader();
    if (leader) {
      createTray();
    } else {
      logger.app("runtime", "info", "instance is not the leader: machine-wide resources stay with it", {
        data: { instancePid: process.pid },
      });
    }
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: APP_VERSION,
      version: APP_VERSION,
    });
    installApplicationMenu({
      locale: app.getLocale(),
      dispatch: dispatchApplicationMenuCommand,
      dispatchNative: dispatchNativeMenuAction,
    });
    // Start the retained launcher as soon as Electron is ready. It can load in
    // parallel with host/plugin boot, so the first post-boot Option+Space does
    // not race the renderer allocation just because backend startup was slow.
    prewarmPluginLauncher();
    const invokeIpc = registerIpc();
    // The backend router is the single seam that forwards a renderer IPC call
    // to a paired remote host; with no remote session registered it returns
    // ROUTE_LOCAL and the local handler runs unchanged. Assigned before the
    // first window can issue IPC. Remote host connections register their
    // sessions here once paired (later stages).
    state.backendRouter = createBackendRouter({
      log: (level, message, data) =>
        logger.app("runtime", level, message, { data: formatRemoteLogData(data) }),
    });
    // Every paired remote `pi-host` opens against the router this boot just
    // created. An empty registry (default install with no user pairing) makes
    // this a full no-op — nothing connects, no backend registers, every
    // renderer call keeps hitting the local handler byte-for-byte.
    const remoteHostsBoot = createRemoteHostsBoot({
      dataDir,
      encryption: {
        // Electron's safeStorage exposes `isEncryptionAvailable`; the port
        // keeps the shorter `isAvailable` name so a Node-side test can drop
        // in a fake without pulling in the Electron type.
        isAvailable: () => safeStorage.isEncryptionAvailable(),
        encryptString: (plain) => safeStorage.encryptString(plain),
        decryptString: (buffer) => safeStorage.decryptString(buffer),
      },
      router: state.backendRouter,
      emit: sendToRenderer,
      getLocalHost: getHost,
      clientInfo: { name: APP_NAME, version: APP_VERSION },
      log: (level, message, data) =>
        logger.app("runtime", level, message, { data: formatRemoteLogData(data) }),
    });
    setActiveRemoteHostsBoot(remoteHostsBoot);
    // Boot in the background: a slow or unreachable host must not delay the
    // first window. Failures for individual hosts are logged inside `open()`.
    void remoteHostsBoot.open().then((opened) => {
      if (opened > 0) {
        logger.app("runtime", "info", "remote hosts connected", { data: String(opened) });
      }
    }).catch((error: unknown) => {
      logger.app("runtime", "warn", "remote host boot failed", { data: String(error) });
    });
    state.agentHostBridge = createAgentHostBridge({
      invoke: invokeIpc,
      channels: IPC.invoke,
      getHost,
      isSessionBusy,
      onQueueChange: (event) => {
        sendToRenderer(IPC.event.agentQueueChanged, event);
        deps.onSessionQueueChange?.();
      },
      log: (level, message, data) => logger.app("runtime", level, message, { data }),
    });
    const control = createMcpControlController({
      invoke: invokeIpc,
      channels: IPC.invoke,
      invokeSessionCollaboration: deps.invokeSessionCollaboration,
      onOperationComplete: async (operation, result, args, source) => {
        const event = mcpControlRendererEvent(operation, result, args, source);
        if (event) sendToRenderer(IPC.event.sessionsChanged, event);
      },
    });
    state.desktopControl = control;
    plugins.setServices({ desktopControl: control });
    // Load the bundled model snapshot at startup without blocking the first
    // window. Startup neither fetches nor rewrites the catalog; the snapshot
    // is refreshed on demand from Settings (see models-dev-catalog / the
    // 13-model-catalog-and-selection spec).
    void modelsDevCatalog.ensureLoaded();
    // The window comes first, the backend second.
    //
    // Host-core boot and plugin activation are the slow half of startup (they
    // load a database, spawn child processes and restore plugins), and none of
    // it is needed to paint a shell: the renderer already shows its boot state
    // and asks for data once IPC answers. Awaiting the backend here put that
    // whole cost in front of the first frame.
    //
    // The boot animation is the one thing that has to be known before that
    // window exists — it travels as a creation argument — so its preference is
    // read from the mirror the settings writer keeps next to the data
    // directory rather than from host-core, which is not up yet.
    if (process.env.PI_DESKTOP_CAPTURE !== "1") {
      state.startupAnimation = await resolveStartupAnimation({
        dataDir,
        settings: readStartupAnimationPreferences(dataDir),
      });
    }
    await ensureWindow();
    attachSplashToShell();
    let bootError: unknown = null;
    try {
      await bootBackends();
    } catch (error) {
      bootError = error;
      logger.app("runtime", "error", "backend boot failed", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
    }
    if (!bootError) planUiProbe.install();
    // In-app model providers own a loopback gateway and the provider row that
    // points at it, so they start once the host can answer. The window has
    // already painted and nothing waits on this: a provider that cannot come up
    // logs one line and stays out of the way, and `start()` gives a failed one a
    // single restart before it gives up. Waiting for the first session instead —
    // which is what this did — left the provider row pointing at a port nothing
    // listened on, and model discovery answered ERR_CONNECTION_REFUSED until the
    // user opened a chat.
    if (!bootError) {
      void startInAppProviders().catch((error: unknown) => {
        // Loud on purpose: a gateway that never came up leaves the provider row
        // pointing at a port nothing answers on, and every turn on it fails with a
        // transport error that says nothing about the cause.
        logger.app("provider", "error", "in-app gateway start failed", {
          data: { error: String(error) },
        });
      });
    }
    const curatorMaintenance = createCuratorMaintenance({
      getHost,
      isBusy: isAnySessionBusy,
      // Reports and the pre-run snapshot live under the installation's data
      // directory, beside the logs the diagnostics bundle already collects.
      dataDir: () => dataDir,
      log: (level, message, data) =>
        logger.app("runtime", level, message, data ? { data } : undefined),
    });
    const scheduledRunner = createScheduledRunner({
      getHost,
      execute: (id) => invokeIpc(IPC.invoke.scheduledExecute, [id, true]),
      report: (error) => logger.app("runtime", "warn", "scheduled task dispatch failed", { data: String(error) }),
      // The curation pass rides this tick rather than owning a timer: one
      // 30-second poll drives both, so neither can run twice or out of phase.
      // The outcome is logged by the pass itself; the tick only waits for it, so
      // a slow pass cannot overlap the next poll.
      maintenance: async () => {
        await curatorMaintenance.run();
        // The supervisor's watchdog shares this clock: a worker that stopped moving
        // is noticed on the same 30-second beat as everything else, and the pass
        // costs nothing when the supervisor is off.
        await runSupervisorWatchdog();
      },
    });
    // The due-task poll dispatches work into host-core. Two instances polling
    // one database would both dispatch the same due schedule, so it belongs to
    // the leader; a follower's schedules still run while the leader is up.
    if (leader) {
      scheduledRunner.start();
      logger.app("runtime", "info", "scheduled runner started");
    }
    // Stop only on a committed quit: a cancelled quit confirmation keeps the
    // app running, and a runner stopped from `before-quit` would stay silent
    // until restart (issue #2048).
    onConfirmedQuit(() => {
      scheduledRunner.stop();
      logger.app("runtime", "info", "scheduled runner stopped", { data: "app-quit" });
    });
    if (!bootError && state.agentHostBridge) {
      // Restore the persisted turn queue now that host-core answers. Restored
      // entries stay held until a controller attaches (D375).
      state.agentHostBridge.agentHost.start().catch((error) => {
        logger.app("runtime", "warn", "agent host queue restore failed", {
          data: String(error),
        });
      });
    }
    const host = getHost();
    // Preferences for the boot animation, when settings were readable. An
    // unreadable backend leaves this null and discovery falls back to the
    // defaults, so a launch with no host still plays what the user dropped in.
    let storedStartupAnimationSettings: { startupAnimation?: unknown } | null = null;
    if (host) {
      try {
        const stored = (await host.call("settings.get")) as {
          language?: unknown;
          theme?: unknown;
          keybindings?: unknown;
          developerMode?: unknown;
          fontScale?: unknown;
          macosWindowTranslucency?: unknown;
          startupAnimation?: unknown;
          preventScreenSleep?: unknown;
          keepAwakeWhileRunning?: unknown;
        } | null;
        applyApplicationMenuSettings(stored);
        applyDeveloperMode(stored);
        applyMacosWindowTranslucency(stored);
        applyPreventScreenSleep(stored);
        applyKeepAwakeWhileRunning(stored);
        storedStartupAnimationSettings = stored;
        await applyNetworkProxyFromAppSettings(stored);
      } catch {
        // Keep the OS-locale menu until settings can be read again, while
        // retaining the historical default launcher fallback for this failure.
        applyPluginLauncherShortcut();
        applyPluginLauncherShortcut();
        applyToggleWindowShortcut();
      }
    } else {
      // If the backend never started, retain the default focused/global path.
      applyPluginLauncherShortcut();
      applyToggleWindowShortcut();
    }
    // Resolve the boot animation before the window exists: the descriptor is a
    // renderer creation argument, so it has to be known by `new BrowserWindow`.
    // The capture rig compares deterministic frames, so a user's animation in
    // front of them would break every scene; it is skipped outright. The E2E
    // harnesses need no guard — each runs against a throwaway
    // `PI_DESKTOP_DATA_DIR`, which has no `startup/` directory to find.
    if (process.env.PI_DESKTOP_CAPTURE !== "1") {
      state.startupAnimation = await resolveStartupAnimation({
        dataDir,
        settings: storedStartupAnimationSettings,
      });
      if (state.startupAnimation) {
        logger.app("lifecycle", "info", "startup animation resolved", {
          data: JSON.stringify({
            fileName: state.startupAnimation.descriptor.fileName,
            byteLength: state.startupAnimation.descriptor.byteLength,
          }),
        });
      }
    }
    await ensureWindow();
    attachSplashToShell();
    // The control server binds one loopback port and advertises itself in one
    // `mcp-control.json`, so it is a machine-wide endpoint like the tray: a
    // follower that started its own would fail to bind and overwrite the
    // leader's descriptor on the way out.
    if (leader && process.env.PI_DESKTOP_MCP_CONTROL === "1") {
      try {
        state.mcpControl = new McpControlServer({
          dataDir,
          invoke: invokeIpc,
          channels: IPC.invoke,
          version: APP_VERSION,
          port: process.env.PI_DESKTOP_MCP_PORT
            ? Number(process.env.PI_DESKTOP_MCP_PORT)
            : undefined,
          controller: state.desktopControl ?? undefined,
          log: (level, message, data) => logger.app("runtime", level, message, { data }),
        });
        await state.mcpControl.start();
      } catch (error) {
        logger.app("runtime", "warn", "MCP control server failed to start", {
          data: String(error),
        });
        state.mcpControl = null;
      }
    }
    // GitHub discovery is delayed and time-bounded. Never start it before the
    // first window exists: a hung feed used to sit in "checking" for ~60s and
    // compete with boot for the net stack.
    // Adopt legacy NSIS baselines before the delayed feed check can start. The
    // filesystem work runs after the first window exists and never blocks boot.
    //
    // Update checking is machine-wide: the download cache, the "already
    // notified" version and the install handoff are one per installation, and
    // two pollers would race the same cache directory. Only the leader checks.
    if (leader) {
      void updater
        .reclaimRelocatedUpdateCache()
        .finally(() => updater.startAutoCheck());
    }
    // createWindow awaits the initial load (loadFile resolves on
    // did-finish-load), so the page is up; give React a beat to mount its
    // event subscriptions before pushing the boot outcome.
    setTimeout(() => {
      sendToRenderer(IPC.event.hostStatus, bootHostStatus(bootError));
      state.applicationBooted = true;
      flushPendingApplicationMenuCommands();
    }, 300);

    // Headless boot probe for automated e2e (scripts/e2e-electron-boot.mjs):
    // verifies the preload bridge, IPC round-trips, and Ctrl+R guard, then quits.
    if (process.env.PI_DESKTOP_BOOT_PROBE === "1") {
      setTimeout(() => {
        void (async () => {
          try {
            const window = getMainWindow();
            const probe = await window!.webContents.executeJavaScript(
              `(async () => {
               const api = window.piDesktop;
               if (!api || typeof api.invoke !== "function") {
                 return { ok: false, reason: "preload api missing" };
               }
               const version = await api.invoke(api.channels.invoke.appGetVersion);
               const windowState =
                 api.platform === "darwin"
                   ? null
                   : await api.invoke(api.channels.invoke.windowControl, {
                       action: "getState",
                     });
               // Project removal channel: a path that cannot have a durable row
               // still has to survive preload -> main -> host-core and come back
               // as the documented idempotent no-op.
               const projectRemove = await api.invoke(
                 api.channels.invoke.projectRemove,
                 { path: "pi-desktop-boot-probe-unknown-project" },
               );
               return {
                 ok: version?.ok === true,
                 version: version?.data?.version,
                 hostProtocol: version?.data?.hostProtocolVersion,
                 platform: api.platform,
                 maximized: windowState?.data?.maximized ?? null,
                 projectRemove: {
                   ok: projectRemove?.ok === true,
                   removed: projectRemove?.data?.removed ?? null,
                   sessionsRemoved: projectRemove?.data?.sessionsRemoved ?? null,
                 },
               };
             })()`,
            );
            let ctrlRPrevented = false;
            const observeCtrlR = (
              event: Electron.Event,
              input: Electron.Input,
            ) => {
              if (
                input.type === "keyDown" &&
                input.code === "KeyR" &&
                input.control &&
                !input.meta &&
                !input.alt &&
                !input.shift
              ) {
                ctrlRPrevented = event.defaultPrevented;
              }
            };
            window!.webContents.on("before-input-event", observeCtrlR);
            try {
              window!.webContents.sendInputEvent({
                type: "keyDown",
                keyCode: "R",
                modifiers: ["control"],
              });
              window!.webContents.sendInputEvent({
                type: "keyUp",
                keyCode: "R",
                modifiers: ["control"],
              });
              await new Promise((resolve) => setTimeout(resolve, 100));
            } finally {
              window!.webContents.removeListener(
                "before-input-event",
                observeCtrlR,
              );
            }
            probe.ctrlRBlocked = ctrlRPrevented;
            probe.appName = app.getName();
            probe.menuCount = Menu.getApplicationMenu()?.items.length ?? 0;
            if (!host || !window) throw new Error("session-list probe requires a healthy desktop");
            probe.sessionList = await runSessionListProbe({
              dataDir,
              host,
              window,
              catalog: modelsDevCatalog,
            });
            console.log("BOOT_PROBE", JSON.stringify(probe));
          } catch (error) {
            console.log(
              "BOOT_PROBE",
              JSON.stringify({ ok: false, reason: String(error) }),
            );
          } finally {
            app.quit();
          }
        })();
      }, 800);
    }
    // Supervision probe (scripts/e2e-supervision.mjs): SIGKILL our own
    // host-core child, then assert the supervisor brings a fresh one back
    // that answers RPCs. Deterministic crash-recovery e2e without pid hunts.
    if (process.env.PI_DESKTOP_SUPERVISION_PROBE === "1") {
      const initialHost = getHost();
      setTimeout(() => {
        logger.app("runtime", "info", "supervision probe: killing host-core");
        (initialHost as any)?.child?.kill("SIGKILL");
      }, 1500);
      const startedAt = Date.now();
      const poll = setInterval(() => {
        void (async () => {
          if (Date.now() - startedAt > 30_000) {
            clearInterval(poll);
            console.log(
              "SUPERVISION_PROBE",
              JSON.stringify({ ok: false, reason: "timeout" }),
            );
            app.quit();
            return;
          }
          const currentHost = getHost();
          if (!currentHost || currentHost === initialHost) return;
          try {
            const health = await currentHost.call<{ ok: boolean }>("app.health");
            clearInterval(poll);
            console.log(
              "SUPERVISION_PROBE",
              JSON.stringify({ ok: health.ok === true, restarted: true }),
            );
            app.quit();
          } catch {
            // restart still settling; keep polling
          }
        })();
      }, 500);
    }
  });
}
