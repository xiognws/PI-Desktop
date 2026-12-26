import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, CloseBehavior } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { api } from "../../lib/api";
import { Button, SegmentedControl, SettingsToggle } from "../../components/ui";
import { SettingsCard, SettingsRow } from "./primitives";

export function DeveloperSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((s) => s.showToast);
  const enabled = settings.developerMode === true;

  const openConsole = async () => {
    try {
      await api.toggleDevTools(true);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { variant: "error" });
    }
  };

  return (
    <SettingsCard title={t("settings.developer")}>
      <SettingsRow
        title={t("settings.developerMode")}
        description={t("settings.developerModeDesc")}
      >
        <SettingsToggle
          checked={enabled}
          label={t("settings.developerMode")}
          onChange={() => void saveSettings({ developerMode: !enabled })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.devTools")}
        description={enabled ? undefined : t("settings.devToolsDisabledHint")}
      >
        <Button variant="secondary" disabled={!enabled} onClick={() => void openConsole()}>
          {t("settings.openDevTools")}
        </Button>
      </SettingsRow>
    </SettingsCard>
  );
}
/**
 * Windows/Linux only: how closing the main window behaves. The first close
 * prompts once (main-process dialog); the remembered choice can be changed
 * here between tray and quit, but never reverted to prompting.
 */
export function CloseBehaviorSection() {
  const { t } = useTranslation();
  const [behavior, setBehavior] = useState<CloseBehavior | null>(null);
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    let cancelled = false;
    void api
      .getCloseBehavior()
      .then(({ behavior: next }) => {
        if (!cancelled) setBehavior(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // The "ask" state (unset) is transient and cannot be re-selected: once a
  // choice is made it is remembered permanently. An unset preference shows
  // no active option.
  const options: [CloseBehavior, string][] = [
    ["tray", "settings.closeBehaviorTray"],
    ["quit", "settings.closeBehaviorQuit"],
  ];

  const choose = async (next: CloseBehavior) => {
    try {
      await api.setCloseBehavior(next);
      setBehavior(next);
    } catch {
      showToast(t("settings.closeBehaviorSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsCard title={t("settings.closeBehaviorTitle")}>
      <SettingsRow
        title={t("settings.closeBehaviorTitle")}
        description={t("settings.closeBehaviorDesc")}
      >
        <SegmentedControl<CloseBehavior>
          value={behavior ?? ("" as CloseBehavior)}
          onChange={(value) => void choose(value)}
          options={options.map(([value, labelKey]) => ({ value, label: t(labelKey) }))}
          label={t("settings.closeBehaviorTitle")}
        />
      </SettingsRow>
    </SettingsCard>
  );
}

/**
 * Main-process-only GPU preference: hardware acceleration can only be
 * disabled before Electron is ready, so the toggle persists to a JSON file
 * the next boot consumes (restart required).
 */
export function HardwareAccelerationSection() {
  const { t } = useTranslation();
  const [disabled, setDisabled] = useState<boolean | null>(null);
  const [storedDisabled, setStoredDisabled] = useState<boolean | null>(null);
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    let cancelled = false;
    void api
      .getHardwareAccelerationDisabled()
      .then(({ disabled: next }) => {
        if (!cancelled) {
          setDisabled(next);
          setStoredDisabled(next);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = async (next: boolean) => {
    try {
      await api.setHardwareAccelerationDisabled(next);
      setDisabled(next);
    } catch {
      showToast(t("settings.hardwareAccelerationSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsCard title={t("settings.hardwareAccelerationTitle")}>
      <SettingsRow
        title={t("settings.hardwareAccelerationDisable")}
        description={t("settings.hardwareAccelerationDesc")}
      >
        <SettingsToggle
          checked={disabled === true}
          label={t("settings.hardwareAccelerationDisable")}
          onChange={() => void toggle(disabled !== true)}
        />
      </SettingsRow>
      {disabled !== null && storedDisabled !== null && disabled !== storedDisabled && (
        <SettingsRow title={t("settings.hardwareAccelerationRestartHint")}>
          <span />
        </SettingsRow>
      )}
    </SettingsCard>
  );
}
