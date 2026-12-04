import { IPC, type UpdatePreference } from "@pi-workspace/shared";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";
import type { AppSettings } from "@pi-workspace/shared";
import { currentSystemProxyRelayUrl } from "../network-proxy";
import { writeStartupAnimationPreferences } from "../window-preferences";
import { writePythonInterpreterPreference } from "../python-preferences.ts";
import { setPreferredPythonPath } from "../python-runtime.ts";
import { hostUnavailable } from "./host-unavailable";

export type SettingsIpcDependencies = {
  registrar: IpcRegistrar;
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
  /**
   * Hand the saved supervisor mode to the bridge that owns it (ADR 0435). The
   * write already succeeded by the time this runs, so it must not throw: a
   * supervisor that cannot be reconfigured is a log line, not a failed save.
   */
  applySupervisorSetting: (settings?: { supervisor?: unknown } | null) => void;
  applyUpdatePreference: (preference: UpdatePreference) => void;
  resolveEffectiveCommandShell: () => Promise<unknown>;
  /**
   * Tell the shell that sessions changed, so a list and an open transcript repaint with
   * the pair the settings now name.
   */
  notifySessionsChanged: (reason: string) => void;
};

/** The four settings keys that name the pair. */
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
      providerId: String(source.smartModeMainProviderId ?? ""),
      modelId: String(source.smartModeMainModelId ?? ""),
    },
    sub: {
      providerId: String(source.smartModeSubProviderId ?? ""),
      modelId: String(source.smartModeSubModelId ?? ""),
    },
  };
};

/** Register app settings and command-shell channels. */
export function registerSettingsIpc({
  registrar,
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
  applySupervisorSetting,
  applyUpdatePreference,
  resolveEffectiveCommandShell,
  notifySessionsChanged,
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
    if (!host) throw hostUnavailable();
    const settings = await host.call("settings.get");
    return normalizeSettings(settings);
  });

  handle(IPC.invoke.networkProxyTest, async (settings: unknown) => {
    return testNetworkProxy(settings);
  });

  handle(IPC.invoke.settingsSet, async (settings: unknown) => {
    if (!host) throw hostUnavailable();
    const validatedSettings = validateSettingsWrite(settings);
    // Read before writing: the settings page is where a pair is edited for everyone, and
    // a session only keeps a snapshot so that a turn has a concrete binding. Without this
    // comparison the write looked global and behaved per-new-session.
    const before = await host.call<AppSettings>("settings.get").catch(() => null);
    const result: AppSettings = await host.call<AppSettings>("settings.set", validatedSettings);
    const pairChanged = SMART_PAIR_KEYS.some(
      (key) =>
        (before as Record<string, unknown> | null)?.[key] !==
        (result as unknown as Record<string, unknown>)[key],
    );
    if (pairChanged) {
      const pair = smartPairOf(result);
      if (pair.main.providerId && pair.main.modelId && pair.sub.providerId && pair.sub.modelId) {
        try {
          await host.call("sessions.syncSmartPair", {
            ...pair,
            // The switch lives on the same page; sending it keeps a session from keeping
            // the old routing shape after the user changed it.
            ...(typeof (result as unknown as Record<string, unknown>).smartModeTurnRouting ===
            "boolean"
              ? {
                  turnRouting: (result as unknown as Record<string, unknown>)
                    .smartModeTurnRouting as boolean,
                }
              : {}),
          });
          notifySessionsChanged("settings.smart-pair");
        } catch (error) {
          // The settings are already saved; failing the write now would tell the user
          // the opposite of what happened. Say it instead, and let the next turn pick the
          // pair up from the settings it reads anyway.
          console.warn("smart pair saved but not applied to running sessions", error);
        }
      }
    }
    // Mirror the boot-animation preference: the next launch resolves the
    // descriptor before host-core answers, when settings are still unreadable.
    writeStartupAnimationPreferences(
      dataDir,
      result as { startupAnimation?: unknown },
    );
    // Same reason for the interpreter: the next launch builds the tool
    // environment before host-core can answer, so the choice is mirrored too.
    if (typeof (validatedSettings as { pythonInterpreterPath?: unknown })
      .pythonInterpreterPath === "string") {
      const chosen = (validatedSettings as { pythonInterpreterPath: string }).pythonInterpreterPath;
      writePythonInterpreterPreference(dataDir, chosen);
      setPreferredPythonPath(chosen);
    }
    const updatePreference = (validatedSettings as { updatePreference?: unknown })
      .updatePreference;
    if (updatePreference === "automatic" || updatePreference === "manual") {
      applyUpdatePreference(updatePreference);
    }
    if (typeof (validatedSettings as { keepAwakeWhileRunning?: unknown })
      .keepAwakeWhileRunning === "boolean") {
      applyKeepAwakeWhileRunning(validatedSettings as { keepAwakeWhileRunning: boolean });
    }
    // The supervisor reads its mode from the saved value, and a change has to
    // reach the running router without a restart (ADR 0435).
    if ((validatedSettings as { supervisor?: unknown }).supervisor !== undefined) {
      applySupervisorSetting(validatedSettings as { supervisor?: unknown });
    }
    if (typeof (validatedSettings as { preventScreenSleep?: unknown })
      .preventScreenSleep === "boolean") {
      applyPreventScreenSleep(validatedSettings as { preventScreenSleep: boolean });
    }
    await applyNetworkProxyFromAppSettings(validatedSettings);
    if (sidecar) {
      try {
        await sidecar.call("sidecar.configure", {
          hostBinary: host.binaryPath,
          dataDir,
          networkProxy: currentNetworkProxy(),
          systemProxyRelayUrl: currentSystemProxyRelayUrl(),
        });
      } catch {
        // Sidecar will pick up PI_DESKTOP_PROXY_JSON on the next spawn.
      }
    }
    applyApplicationMenuSettings(
      validatedSettings as {
        language?: unknown;
        theme?: unknown;
        keybindings?: unknown;
        developerMode?: unknown;
        // A docked plugin view follows the saved type scale (D343), so the
        // Appearance write has to carry it to the host's view zoom.
        fontScale?: unknown;
      } | null,
    );
    applyDeveloperMode(validatedSettings as { developerMode?: unknown } | null);
    return result;
  });

  handle(IPC.invoke.commandShellList, async () => resolveEffectiveCommandShell());
}
