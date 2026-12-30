/**
 * Agent behavior destination (D684): what a new conversation starts with, and
 * what the agent is allowed to do while it runs.
 *
 * Session defaults and Execution replace the old Defaults card, which had
 * grown into the page's catch-all: it mixed these decisions with transcript
 * presentation and composer input, which are now the Conversation
 * destination.
 */
import type { AppSettings, GlobalPermissionMode } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { Button, Input, SegmentedControl, SettingsToggle } from "../../../components/ui";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { useAppStore } from "../../../stores/app-store";
import { resolveSessionAutoArchiveDays, SESSION_AUTO_ARCHIVE_DAYS } from "../../../lib/session-auto-archive";
import { ComputerUseSettings } from "../computer-use/ComputerUseSettings";
import { ToolResultLimitsSettings } from "./ToolResultLimitsSettings";
import { CommandShellRow, SettingsCard, SettingsRow } from "../primitives";
import { ProviderRetrySettings } from "./ProviderRetrySettings";

export function AgentBehaviorSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const providers = useAppStore((state) => state.providers);
  return (
    <div className="settings-stack">
      <SettingsCard title={t("settings.sessionDefaults")}>
        <SettingsRow title={t("settings.mode")}>
          <SegmentedControl
            value={settings.defaultMode === "ptc" ? "ptc" : "agent"}
            onChange={(value) => void saveSettings({ defaultMode: value })}
            options={[
              { value: "agent", label: t("settings.modeAgent") },
              { value: "ptc", label: t("settings.modePtc") },
            ]}
            label={t("settings.mode")}
            role="group"
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.permissionMode")}
          description={t("settings.permissionModeDesc")}
        >
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.permissionMode")}
            value={settings.defaultPermissionMode ?? "ask"}
            onChange={(mode) =>
              void saveSettings({
                defaultPermissionMode: mode as GlobalPermissionMode,
              })
            }
            options={[
              { id: "ask", label: t("settings.permissionModeAsk") },
              {
                id: "accept-edits",
                label: t("settings.permissionModeAcceptEdits"),
              },
              { id: "auto", label: t("settings.permissionModeAuto") },
            ]}
          />
        </SettingsRow>
        <CommandShellRow settings={settings} saveSettings={saveSettings} />
      </SettingsCard>

      <SmartModeSettingsCard settings={settings} saveSettings={saveSettings} />

      <SettingsCard title={t("settings.sessions")}>
        <SettingsRow title={t("settings.sessionAutoArchive")} description={t("settings.sessionAutoArchiveDesc")}>
          <SettingsMenuSelect
            label={t("settings.sessionAutoArchive")}
            value={String(resolveSessionAutoArchiveDays(settings.sessionAutoArchiveDays) ?? "off")}
            options={[
              { id: "off", label: t("settings.sessionAutoArchiveOff") },
              ...SESSION_AUTO_ARCHIVE_DAYS.map(days => ({ id: String(days), label: t("settings.sessionAutoArchiveDays", { days }) })),
            ]}
            onChange={(id) => {
              const days = resolveSessionAutoArchiveDays(Number(id));
              if (id === "off" || days) void saveSettings({ sessionAutoArchiveDays: days ?? null });
            }}
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard
        title={t("settings.skillReview")}
        caption={t("settings.skillReviewCaption")}
      >
        <SettingsRow
          title={t("settings.skillReviewEnabled")}
          description={t("settings.skillReviewEnabledDesc")}
        >
          <SettingsToggle
            checked={settings.skillReviewAfterTurn !== false}
            label={t("settings.skillReviewEnabled")}
            onChange={() =>
              void saveSettings({
                skillReviewAfterTurn: settings.skillReviewAfterTurn === false,
              })
            }
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.skillReviewProvider")}
          description={t("settings.skillReviewProviderDesc")}
        >
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.skillReviewProvider")}
            value={settings.skillReviewProviderId ?? ""}
            onChange={(id) => void saveSettings({ skillReviewProviderId: id || null })}
            options={[
              { id: "", label: t("settings.skillReviewProviderFollow") },
              ...providers.map((row) => ({ id: row.id, label: row.name })),
            ]}
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.skillReviewModel")}
          description={t("settings.skillReviewModelDesc")}
        >
          <Input
            // Remounting on the stored value keeps the field in step with an edit
            // made elsewhere, without writing settings on every keystroke.
            key={settings.skillReviewModelId ?? ""}
            defaultValue={settings.skillReviewModelId ?? ""}
            placeholder={t("settings.skillReviewModelPlaceholder")}
            aria-label={t("settings.skillReviewModel")}
            onBlur={(event) =>
              void saveSettings({ skillReviewModelId: event.target.value.trim() || null })
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title={t("settings.execution")}>
        {settings.codemodeEnabled === true && (
          <SettingsRow title={t("settings.legacyAgentScripts")} description={t("settings.legacyAgentScriptsDesc")}>
            <Button variant="secondary" onClick={() => void saveSettings({ codemodeEnabled: false })}>
              {t("settings.disableAgentScripts")}
            </Button>
          </SettingsRow>
        )}
        <SettingsRow
          title={t("settings.foregroundCacheWarming")}
          description={t("settings.foregroundCacheWarmingDesc")}
        >
          <SettingsToggle
            checked={settings.foregroundCacheWarmingEnabled === true}
            label={t("settings.foregroundCacheWarming")}
            onChange={() => void saveSettings({ foregroundCacheWarmingEnabled: !settings.foregroundCacheWarmingEnabled })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.backgroundJobContinuation")} description={t("settings.backgroundJobContinuationDesc")}>
          <SettingsToggle
            checked={settings.backgroundJobContinuationEnabled !== false}
            label={t("settings.backgroundJobContinuation")}
            onChange={() => void saveSettings({ backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled === false })}
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.backgroundJobAutoResume")}
          description={t("settings.backgroundJobAutoResumeDesc")}
        >
          <SettingsToggle
            checked={settings.backgroundJobAutoResumeEnabled !== false}
            label={t("settings.backgroundJobAutoResume")}
            onChange={() => void saveSettings({ backgroundJobAutoResumeEnabled: settings.backgroundJobAutoResumeEnabled === false })}
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.infiniteProviderRetry")}
          description={t("settings.infiniteProviderRetryDesc")}
        >
          <SettingsToggle
            checked={settings.infiniteProviderRetry === true}
            label={t("settings.infiniteProviderRetry")}
            onChange={() => void saveSettings({ infiniteProviderRetry: settings.infiniteProviderRetry !== true })}
          />
        </SettingsRow>
      </SettingsCard>

      <ProviderRetrySettings rules={settings.providerRetryRules ?? []} saveSettings={saveSettings} />

      <ComputerUseSettings t={t} settings={settings} saveSettings={saveSettings} />

      <ToolResultLimitsSettings />
    </div>
  );
}

/**
 * Smart mode (ADR 0405): the app-wide model pair the composer's "smart" entry
 * turns a conversation into. A session snapshots this pair on selection, so an
 * edit here reaches live sessions through `sessions.syncSmartPair`.
 */
function SmartModeSettingsCard({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const providers = useAppStore((state) => state.providers);
  const modelsOf = (providerId: string | null | undefined) =>
    (providers.find((row) => row.id === providerId)?.models ?? []).map((binding) => ({
      id: binding.id,
      label: binding.alias?.trim() || binding.id,
    }));
  const noneOption = [{ id: "", label: t("settings.smartModeNone") }];
  const providerOptions = [...noneOption, ...providers.map((row) => ({ id: row.id, label: row.name }))];
  return (
    <SettingsCard title={t("settings.smartMode")} caption={t("settings.smartModeCaption")}>
      <SettingsRow title={t("settings.smartModeMain")} description={t("settings.smartModeMainDesc")}>
        <>
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.smartModeProvider")}
            value={settings.smartModeMainProviderId ?? ""}
            onChange={(id) =>
              void saveSettings({
                smartModeMainProviderId: id || null,
                smartModeMainModelId: null,
              })
            }
            options={providerOptions}
          />
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.smartModeModel")}
            value={settings.smartModeMainModelId ?? ""}
            onChange={(id) => void saveSettings({ smartModeMainModelId: id || null })}
            options={[...noneOption, ...modelsOf(settings.smartModeMainProviderId)]}
          />
        </>
      </SettingsRow>
      <SettingsRow title={t("settings.smartModeSub")} description={t("settings.smartModeSubDesc")}>
        <>
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.smartModeProvider")}
            value={settings.smartModeSubProviderId ?? ""}
            onChange={(id) =>
              void saveSettings({
                smartModeSubProviderId: id || null,
                smartModeSubModelId: null,
              })
            }
            options={providerOptions}
          />
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.smartModeModel")}
            value={settings.smartModeSubModelId ?? ""}
            onChange={(id) => void saveSettings({ smartModeSubModelId: id || null })}
            options={[...noneOption, ...modelsOf(settings.smartModeSubProviderId)]}
          />
        </>
      </SettingsRow>
      <SettingsRow
        title={t("settings.smartModeTurnRouting")}
        description={t("settings.smartModeTurnRoutingDesc")}
      >
        <SettingsToggle
          checked={settings.smartModeTurnRouting !== false}
          label={t("settings.smartModeTurnRouting")}
          onChange={() =>
            void saveSettings({ smartModeTurnRouting: settings.smartModeTurnRouting === false })
          }
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.smartModeDelegateToSub")}
        description={t("settings.smartModeDelegateToSubDesc")}
      >
        <SettingsToggle
          checked={settings.smartModeDelegateToSub !== false}
          label={t("settings.smartModeDelegateToSub")}
          onChange={() =>
            void saveSettings({ smartModeDelegateToSub: settings.smartModeDelegateToSub === false })
          }
        />
      </SettingsRow>
    </SettingsCard>
  );
}
