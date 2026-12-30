/**
 * The settings write is stored before the main process applies its side
 * effects. A failing side effect used to reject the whole `settings.set`
 * invocation, which made the renderer roll the control back: the value was in
 * the database but only showed up after a restart. These cases pin the split.
 */
import { describe, expect, it, vi } from "vitest";
import { IPC } from "@pi-desktop/shared";
import { registerSettingsIpc } from "./settings-ipc";

vi.mock("../network-proxy", () => ({
  currentSystemProxyRelayUrl: () => null,
}));

type Handler = (...args: any[]) => Promise<any>;

function harness(options: {
  proxyThrows?: boolean;
  menuThrows?: boolean;
  writeRejects?: boolean;
} = {}) {
  const handlers = new Map<string, Handler>();
  const sideEffectFailures: Array<{ step: string; error: unknown }> = [];
  const appliedMenuSettings: unknown[] = [];
  const call = vi.fn(async (method: string) => {
    if (method === "settings.get") return { theme: "dark", language: "auto" };
    if (method === "settings.set") {
      if (options.writeRejects) throw new Error("host refused the write");
      return { ok: true as const };
    }
    return { ok: true as const };
  });
  const host = { call, binaryPath: "pi-desktop-host-core.exe" };

  registerSettingsIpc({
    registrar: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn) } as never,
    sendToRenderer: vi.fn(),
    getHost: () => host as never,
    getSidecar: () => null,
    dataDir: "D:/data",
    normalizeSettings: (value: unknown) => value,
    validateSettingsWrite: (value: unknown) => value,
    testNetworkProxy: async () => ({}),
    applyNetworkProxyFromAppSettings: async () => {
      if (options.proxyThrows) throw new Error("proxy apply failed");
      return {};
    },
    currentNetworkProxy: () => null,
    applyApplicationMenuSettings: (settings?: unknown) => {
      appliedMenuSettings.push(settings);
      if (options.menuThrows) throw new Error("menu apply failed");
    },
    applyDeveloperMode: () => undefined,
    applyPreventScreenSleep: () => undefined,
    applyKeepAwakeWhileRunning: () => undefined,
    applyForegroundCacheWarming: () => undefined,
    applyUpdatePreference: () => undefined,
    applyUpdateChannel: () => undefined,
    resolveEffectiveCommandShell: async () => "bash",
    logWriteSideEffectFailure: (step: string, error: unknown) => {
      sideEffectFailures.push({ step, error });
    },
  });

  const write = async () => {
    const handler = handlers.get(IPC.invoke.settingsSet);
    if (!handler) throw new Error("settings.set handler was not registered");
    return handler({ theme: "light" });
  };

  return { write, sideEffectFailures, appliedMenuSettings, call };
}

describe("settings.set side effects", () => {
  it("keeps the write acknowledged when the proxy apply fails", async () => {
    const { write, sideEffectFailures, appliedMenuSettings } = harness({ proxyThrows: true });

    await expect(write()).resolves.toEqual({ ok: true });
    expect(sideEffectFailures.map((entry) => entry.step)).toContain("networkProxy");
    // Appearance is applied before the failing network step, so the window is
    // already on the new theme even though the proxy refused the new config.
    expect(appliedMenuSettings).toHaveLength(1);
    expect(appliedMenuSettings[0]).toMatchObject({ theme: "light" });
  });

  it("keeps the write acknowledged when applying the menu settings throws", async () => {
    const { write, sideEffectFailures } = harness({ menuThrows: true });

    await expect(write()).resolves.toEqual({ ok: true });
    expect(sideEffectFailures.map((entry) => entry.step)).toContain("applyApplicationMenuSettings");
  });

  it("still rejects when the host refuses the write itself", async () => {
    const { write, appliedMenuSettings } = harness({ writeRejects: true });

    await expect(write()).rejects.toThrow("host refused the write");
    // Nothing was stored, so no appearance is applied and the renderer is
    // allowed to roll the control back.
    expect(appliedMenuSettings).toHaveLength(0);
  });
});
