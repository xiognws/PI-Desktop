import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "@pi-desktop/shared";
import type { AppState } from "../app-state";
import type { CatalogRuntime } from "../runtime/catalog-runtime";
import type { SessionRuntime } from "../runtime/session-runtime";

const mocks = vi.hoisted(() => ({
  setSettings: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  api: { setSettings: mocks.setSettings },
}));

const { createCatalogSlice } = await import("./catalog-slice");

function makeSettings(theme: string): AppSettings {
  return { theme } as unknown as AppSettings;
}

function setup(theme: string) {
  const refreshProviders = vi.fn(async () => undefined);
  let state = {
    settings: makeSettings(theme),
    refreshProviders,
    showToast: mocks.showToast,
  } as unknown as AppState;

  const set = (updater: Partial<AppState> | ((current: AppState) => Partial<AppState>)) => {
    const patch = typeof updater === "function" ? updater(state) : updater;
    state = { ...state, ...patch };
  };
  const get = () => state;

  const slice = createCatalogSlice({
    get,
    set: set as never,
    catalogRuntime: {} as unknown as CatalogRuntime,
    sessionRuntime: {} as unknown as SessionRuntime,
    withoutRecordKey: <T,>(record: Record<string, T>, key: string) => {
      const next = { ...record };
      delete next[key];
      return next;
    },
  });

  return { slice, current: () => state, refreshProviders };
}

describe("catalog slice saveSettings failure visibility", () => {
  beforeEach(() => {
    mocks.setSettings.mockReset();
    mocks.showToast.mockReset();
  });

  it("keeps the previous settings and reports a rejected write", async () => {
    const { slice, current, refreshProviders } = setup("dark");
    mocks.setSettings.mockRejectedValue(new Error("host RPC timeout: settings.set"));

    await expect(
      slice.saveSettings({ theme: "plugin:pi.theme.opencode:opencode-dark" }),
    ).resolves.toBeUndefined();

    expect(current().settings?.theme).toBe("dark");
    expect(refreshProviders).not.toHaveBeenCalled();
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
    expect(mocks.showToast).toHaveBeenCalledWith("host RPC timeout: settings.set", {
      variant: "error",
    });
  });

  it("applies the write and refreshes providers when the host accepts it", async () => {
    const { slice, current, refreshProviders } = setup("dark");
    mocks.setSettings.mockResolvedValue(undefined);

    await slice.saveSettings({ theme: "plugin:pi.theme.opencode:opencode-dark" });

    expect(current().settings?.theme).toBe("plugin:pi.theme.opencode:opencode-dark");
    expect(refreshProviders).toHaveBeenCalledTimes(1);
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it("keeps the accepted write and reports a failed provider refresh", async () => {
    const { slice, current, refreshProviders } = setup("dark");
    mocks.setSettings.mockResolvedValue(undefined);
    refreshProviders.mockRejectedValue(new Error("host unavailable"));

    await expect(slice.saveSettings({ theme: "light" })).resolves.toBeUndefined();

    expect(current().settings?.theme).toBe("light");
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
    expect(mocks.showToast).toHaveBeenCalledWith("host unavailable", { variant: "error" });
  });
});
