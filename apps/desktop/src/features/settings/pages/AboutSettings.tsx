/**
 * Info destination: what is installed and the diagnostics that stay on the
 * local machine (logs). The Developer card stays here because the things it
 * unlocks are diagnostics, not preferences. Online updates and feedback are
 * intentionally absent: this client is distributed locally on an intranet.
 */
import type { AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";
import { Button } from "../../../components/ui";
import { DeveloperSection } from "../developer-sections";
import { SettingsCard, SettingsRow } from "../primitives";
import { useStartupGuideRequest } from "../../startup/startup-guide-request";

export function AboutSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings | null;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const version = useAppStore((s) => s.version);
  return (
    <div className="settings-stack">
      <div className="settings-about-hero">
        <div className="settings-about-hero-name">{version?.name || "Pi Workspace"}</div>
        <div className="settings-about-hero-version">
          {t("settings.aboutVersion", { version: version?.version ?? "" })}
        </div>
        <div className="settings-about-hero-meta">
          protocol {version?.protocolVersion} · host {version?.hostVersion}
        </div>
      </div>
      <SettingsCard>
        <SettingsRow
          title={t("settings.startupGuide")}
          description={t("settings.startupGuideDesc")}
        >
          <Button
            variant="secondary"
            data-action="replay-startup-guide"
            onClick={() => useStartupGuideRequest.getState().request()}
          >
            {t("settings.openStartupGuide")}
          </Button>
        </SettingsRow>
        <SettingsRow title={t("settings.logs")}>
          <Button variant="secondary" onClick={() => void api.openLogs()}>
            {t("settings.openLogs")}
          </Button>
        </SettingsRow>
      </SettingsCard>

      {settings && (
        <DeveloperSection settings={settings} saveSettings={saveSettings} />
      )}
    </div>
  );
}
