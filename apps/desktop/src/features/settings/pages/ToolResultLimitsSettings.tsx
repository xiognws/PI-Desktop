import { useTranslation } from "react-i18next";
import { SettingsCard } from "../primitives";
import { SettingsToggle } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { useLiveCardSettings } from "../../../features/updates/use-live-card-settings";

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
  const settings = useAppStore((state) => state.settings);
  const saveSettings = useLiveCardSettings();

  // The pipeline stages are on by default, so an unset stored value renders as
  // on rather than off.
  const elision = settings?.toolResultElision !== false;
  const bounding = settings?.toolResultBounding !== false;
  const dedup = settings?.toolResultDedup !== false;

  const set = (
    key: "toolResultElision" | "toolResultBounding" | "toolResultDedup",
    value: boolean,
  ) => {
    void saveSettings({ [key]: value });
  };

  return (
    <SettingsCard
      title={t("toolResultLimits.title")}
      description={`${t("toolResultLimits.description")} ${t("toolResultLimits.footer")}`}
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
