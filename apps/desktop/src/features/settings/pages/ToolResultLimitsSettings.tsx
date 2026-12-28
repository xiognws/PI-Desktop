import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { SettingsCard } from "../primitives";
import { SettingsToggle } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { useSettingsMutation } from "../hooks";

/**
 * Tool-result content controls.
 *
 * The three stages run in a fixed order — dedup, elision, bounding — before a
 * request is sent, so the toggles are independent: turning one off never
 * changes what the others do. All three are on by default because that is how
 * the pipeline already behaved; turning one off is only a rollback path for a
 * session that needs the raw tool output in the model context.
 */
export function ToolResultLimitsSettings() {
  const { t } = useTranslation();
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const mutation = useSettingsMutation<Partial<AppSettings>>();

  if (!settings) return null;
  // The pipeline stages are on by default, so an unset stored value renders as
  // on rather than off.
  const elision = settings.toolResultElision !== false;
  const bounding = settings.toolResultBounding !== false;
  const dedup = settings.toolResultDedup !== false;

  const set = (
    key: "toolResultElision" | "toolResultBounding" | "toolResultDedup",
    value: boolean,
  ) => {
    mutation.mutate({ [key]: value }, { onSettled: saveSettings });
  };

  return (
    <SettingsCard
      icon="✂️"
      title={t("toolResultLimits.title")}
      description={t("toolResultLimits.description")}
      footer={t("toolResultLimits.footer")}
    >
      <SettingsToggle
        checked={dedup}
        label={t("toolResultLimits.dedup.label")}
        onChange={() => set("toolResultDedup", !dedup)}
      />
      <SettingsToggle
        checked={elision}
        label={t("toolResultLimits.elision.label")}
        onChange={() => set("toolResultElision", !elision)}
      />
      <SettingsToggle
        checked={bounding}
        label={t("toolResultLimits.bounding.label")}
        onChange={() => set("toolResultBounding", !bounding)}
      />
    </SettingsCard>
  );
}
