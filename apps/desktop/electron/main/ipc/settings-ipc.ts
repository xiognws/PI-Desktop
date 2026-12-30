import {
  IPC,
  isSubagentStyle,
  type UpdateChannel,
  type UpdatePreference,
} from "@pi-desktop/shared";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";
import type { LiveCallService } from "../live-voice/call-service";
import type { AppSettings } from "@pi-desktop/shared";
import { currentSystemProxyRelayUrl } from "../network-proxy";

const CACHE_WARMING_SETTINGS = [
  "codemodeEnabled", "computerUse", "inlineVisualizations",
  "backgroundJobContinuationEnabled", "backgroundJobAutoResumeEnabled", "defaultCommandShell", "jevEnabled",
  "defaultProviderId", "defaultModelId", "defaultMode", "language",
  "imageGeneration", "imageGenerationModels", "contextStrategy",
] as const satisfies readonly (keyof AppSettings)[];

function cacheWarmingSettingsChanged(patch: unknown, before: AppSettings, after: AppSettings): boolean {
  if (!patch || typeof patch !== "object") return false;
  return CACHE_WARMING_SETTINGS.some(key => Object.hasOwn(patch, key) &&
    JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

/** The four settings keys that name the Smart-mode pair. */
const SMART_PAIR_KEYS = [
  "smartModeMainProviderId",
  "smartModeMainModelId",
  "smartModeSubProviderId",
  "smartModeSubModelId",
] as const;

const smartPairOf = (settings: unknown) => {
  const source = (settings ?? {}) as Record<string, unknown>;
  return {
    main: {
      providerId: typeof source.smartModeMainProviderId === "string" ? source.smartModeMainProviderId : "",
      modelId: typeof source.smartModeMainModelId === "string" ? source.smartModeMainModelId : "",
    },
    sub: {
      providerId: typeof source.smartModeSubProviderId === "string" ? source.smartModeSubProviderId : "",
      modelId: typeof source.smartModeSubModelId === "string" ? source.smartModeSubModelId : "",
    },
    ...(typeof source.smartModeTurnRouting === "boolean"
      ? { turnRouting: source.smartModeTurnRouting }
      : {}),
  };
};

export type SettingsIpcDependencies = {
  registrar: IpcRegistrar;
  sendToRenderer: (channel: string, payload: unknown) => void;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  normalizeSettings: (settings: unknown) => unknown;
  validateSettingsWrite: (settings: unknown) => any;
  testNetworkProxy: (settings: unknown) => Promise<unknown>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  currentNetworkProxy: () => unknown;
  applyApplicationMenuSettings: (settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
    fontScale?: unknown;
  } | null) => void;
  applyDeveloperMode: (settings?: { developerMode?: unknown } | null) => void;
  applyPreventScreenSleep: (settings?: { preventScreenSleep?: unknown } | null) => void;
  applyKeepAwakeWhileRunning: (settings?: { keepAwakeWhileRunning?: unknown } | null) => void;
  applyForegroundCacheWarming: (settings?: { foregroundCacheWarmingEnabled?: unknown } | null) => void;
  applyUpdatePreference: (preference: UpdatePreference) => void;
  applyUpdateChannel: (channel: UpdateChannel) => void;
  resolveEffectiveCommandShell: () => Promise<unknown>;
  /**
   * Records a post-write side-effect failure. The settings write has already
   * landed at that point, so the renderer must not be told the save failed.
   */
  logWriteSideEffectFailure?: (step: string, error: unknown) => void;
  liveCallService?: Pick<LiveCallService, "beginSettingsWrite" | "settingsWritten">;
};

/** Register app settings and command-shell channels. */
export function registerSettingsIpc({
  registrar,
  sendToRenderer,
  getHost,
  getSidecar,
  dataDir,
  normalizeSettings,
  validateSettingsWrite,
  testNetworkProxy,
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  applyForegroundCacheWarming,
  applyUpdatePreference,
  applyUpdateChannel,
  resolveEffectiveCommandShell,
  logWriteSideEffectFailure,
  liveCallService,
}: SettingsIpcDependencies): void {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      return fn(...args);
    });
  };

  handle(IPC.invoke.settingsGet, async () => {
    if (!host) throw new Error("host unavailable");
    const settings = await host.call("settings.get");
    return normalizeSettings(settings);
  });

  handle(IPC.invoke.networkProxyTest, async (settings: unknown) => {
    return testNetworkProxy(settings);
  });

  handle(IPC.invoke.settingsSet, async (settings: unknown) => {
    const owner = host;
    if (!owner) throw new Error("host unavailable");
    const validatedSettings = validateSettingsWrite(settings);
    const currentSettings = await owner.call<AppSettings>("settings.get");
    const prospectiveSettings = validatedSettings && typeof validatedSettings === "object" && !Array.isArray(validatedSettings)
      ? { ...currentSettings, ...(validatedSettings as Partial<AppSettings>) }
      : currentSettings;
    const releaseSettingsWrite = liveCallService?.beginSettingsWrite(prospectiveSettings);
    // A side effect that runs after `settings.set` has stored the value must
    // never turn a completed write into a reported failure: the renderer rolls
    // the control back on a rejected write, which is exactly how a saved theme
    // ends up applying only after a restart. Each step is isolated and logged.
    const runSideEffect = async (step: string, run: () => unknown | Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        logWriteSideEffectFailure?.(step, error);
      }
    };
    let result: { ok: true };
    try {
      result = await owner.call<{ ok: true }>("settings.set", validatedSettings);
      // Appearance and the menu are what the user just changed and are visible
      // at once, so they are applied before network and sidecar work: a later
      // failure must not leave the window painting the previous theme.
      await runSideEffect("applyApplicationMenuSettings", () =>
        applyApplicationMenuSettings(validatedSettings as {
          language?: unknown;
          theme?: unknown;
          keybindings?: unknown;
          developerMode?: unknown;
          // A docked plugin view follows the saved type scale (D343), so the
          // Appearance write has to carry it to the host's view zoom.
          fontScale?: unknown;
        } | null),
      );
      // Read before writing: the settings page is where a pair is edited for
      // everyone, and a session only keeps a snapshot so that a turn has a
      // concrete binding. Without this comparison the write looked global and
      // behaved per-new-session.
      const pairChanged = SMART_PAIR_KEYS.some(
        (key) =>
          (currentSettings as Record<string, unknown> | null)?.[key] !==
          (prospectiveSettings as unknown as Record<string, unknown>)[key],
      );
      if (pairChanged) {
        const pair = smartPairOf(prospectiveSettings);
        if (pair.main.providerId && pair.main.modelId && pair.sub.providerId && pair.sub.modelId) {
          try {
            await owner.call("sessions.syncSmartPair", pair);
            sendToRenderer(IPC.event.sessionsChanged, { reason: "session.smartModePair" });
          } catch {
            // The settings write already succeeded; a failed propagation is
            // logged and re-applied by the next turn launch.
          }
        }
      }
      if (getHost() === owner) {
        const invalidation = cacheWarmingSettingsChanged(validatedSettings, currentSettings, prospectiveSettings)
          ? getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined)
          : undefined;
        if (typeof validatedSettings?.foregroundCacheWarmingEnabled === "boolean") {
          applyForegroundCacheWarming(validatedSettings);
        }
        await invalidation;
      }
      // settings.set acknowledges the write; it does not return the stored settings.
      const style = validatedSettings?.subagentStyle;
      if (isSubagentStyle(style)) {
        sendToRenderer(IPC.event.settingsChanged, { subagentStyle: style });
      }
      // Everything after this point runs once the settings are already stored;
      // none of it may turn a completed write into a reported failure.
      await runSideEffect("liveCallSettingsWritten", () => liveCallService?.settingsWritten(prospectiveSettings));
    } finally {
      releaseSettingsWrite?.();
    }
    const updatePreference = (validatedSettings as { updatePreference?: unknown })
      .updatePreference;
    if (updatePreference === "automatic" || updatePreference === "manual") {
      await runSideEffect("applyUpdatePreference", () => applyUpdatePreference(updatePreference));
    }
    const updateChannel = (validatedSettings as { updateChannel?: unknown })
      .updateChannel;
    if (updateChannel === "stable" || updateChannel === "beta") {
      await runSideEffect("applyUpdateChannel", () => applyUpdateChannel(updateChannel));
    }
    if (typeof (validatedSettings as { keepAwakeWhileRunning?: unknown })
      .keepAwakeWhileRunning === "boolean") {
      await runSideEffect("applyKeepAwakeWhileRunning", () =>
        applyKeepAwakeWhileRunning(validatedSettings as { keepAwakeWhileRunning: boolean }),
      );
    }
    if (typeof (validatedSettings as { preventScreenSleep?: unknown })
      .preventScreenSleep === "boolean") {
      await runSideEffect("applyPreventScreenSleep", () =>
        applyPreventScreenSleep(validatedSettings as { preventScreenSleep: boolean }),
      );
    }
    await runSideEffect("networkProxy", () => applyNetworkProxyFromAppSettings(validatedSettings));
    const owningSidecar = sidecar;
    if (owningSidecar) {
      await runSideEffect("sidecarConfigure", () =>
        owningSidecar.call("sidecar.configure", {
          hostBinary: owner.binaryPath,
          dataDir,
          networkProxy: currentNetworkProxy(),
          systemProxyRelayUrl: currentSystemProxyRelayUrl(),
        }),
      );
    }
    await runSideEffect("applyDeveloperMode", () =>
      applyDeveloperMode(validatedSettings as { developerMode?: unknown } | null),
    );
    return result;
  });

  handle(IPC.invoke.commandShellList, async () => resolveEffectiveCommandShell());
}
