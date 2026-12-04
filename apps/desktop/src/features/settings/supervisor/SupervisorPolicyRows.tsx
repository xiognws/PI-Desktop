/**
 * The supervisor's rules, actors and worker ceiling (ADR 0439).
 *
 * Three settings that only mean something together: which thread keys unsolicited
 * work may act on, whose requests count, and how many workers may run at once. They
 * live in one component because a policy edited in three unrelated places is how a
 * deployment ends up with rules nobody can predict.
 *
 * Each field is a draft committed on blur: typing a rule character by character must
 * not reconfigure the running supervisor on every keystroke.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  resolveSupervisorActors,
  resolveSupervisorWatchdog,
  resolveSupervisorMaxWorkers,
  resolveSupervisorRules,
  SUPERVISOR_MAX_WORKERS,
  type AppSettings,
} from "@pi-workspace/shared";
import { Input, SettingsToggle, Textarea } from "../../../components/ui";
import { SettingsRow } from "../primitives";

/** One rule or actor per line: a textarea of text, edited as text. */
function linesOf(entries: readonly string[]): string {
  return entries.join("\n");
}

function entriesOf(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function SupervisorPolicyRows({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const rules = resolveSupervisorRules(settings.supervisorRules);
  const actors = resolveSupervisorActors(settings.supervisorActors);
  const maxWorkers = resolveSupervisorMaxWorkers(settings.supervisorMaxWorkers);
  const watchdog = resolveSupervisorWatchdog(settings.supervisorWatchdog);

  const [rulesDraft, setRulesDraft] = useState(() => linesOf(rules));
  const [actorsDraft, setActorsDraft] = useState(() => linesOf(actors));
  const [workersDraft, setWorkersDraft] = useState(String(maxWorkers));

  // A settings write can land from somewhere else (another window, a config sync);
  // the drafts follow it unless the field is being edited right now.
  useEffect(() => setRulesDraft(linesOf(rules)), [rules.join("\n")]);
  useEffect(() => setActorsDraft(linesOf(actors)), [actors.join("\n")]);
  useEffect(() => setWorkersDraft(String(maxWorkers)), [maxWorkers]);

  const commitRules = async () => {
    const next = entriesOf(rulesDraft);
    if (linesOf(next) === linesOf(rules)) return;
    setRulesDraft(linesOf(next));
    await saveSettings({ supervisorRules: next });
  };

  const commitActors = async () => {
    const next = entriesOf(actorsDraft);
    if (linesOf(next) === linesOf(actors)) return;
    setActorsDraft(linesOf(next));
    await saveSettings({ supervisorActors: next });
  };

  const commitWorkers = async () => {
    // The same clamp the shared resolver and the kernel apply, so a typed `0` or
    // `999` becomes a value the supervisor can actually use.
    const next = resolveSupervisorMaxWorkers(Number(workersDraft));
    setWorkersDraft(String(next));
    if (next === maxWorkers) return;
    await saveSettings({ supervisorMaxWorkers: next });
  };

  return (
    <>
      <SettingsRow
        title={t("settings.supervisorRules")}
        description={t("settings.supervisorRulesDesc")}
      >
        <Textarea
          rows={3}
          value={rulesDraft}
          placeholder={t("settings.supervisorRulesPlaceholder")}
          aria-label={t("settings.supervisorRules")}
          onChange={(event) => setRulesDraft(event.target.value)}
          onBlur={() => void commitRules()}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.supervisorActors")}
        description={t("settings.supervisorActorsDesc")}
      >
        <Textarea
          rows={2}
          value={actorsDraft}
          placeholder={t("settings.supervisorActorsPlaceholder")}
          aria-label={t("settings.supervisorActors")}
          onChange={(event) => setActorsDraft(event.target.value)}
          onBlur={() => void commitActors()}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.supervisorWatchdog")}
        description={t("settings.supervisorWatchdogDesc")}
      >
        <SettingsToggle
          checked={watchdog}
          label={t("settings.supervisorWatchdog")}
          onChange={() => void saveSettings({ supervisorWatchdog: !watchdog })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.supervisorMaxWorkers")}
        description={t("settings.supervisorMaxWorkersDesc")}
      >
        <div className="settings-number-control">
          <Input
            type="number"
            min={SUPERVISOR_MAX_WORKERS.min}
            max={SUPERVISOR_MAX_WORKERS.max}
            step={1}
            inputMode="numeric"
            value={workersDraft}
            aria-label={t("settings.supervisorMaxWorkers")}
            onChange={(event) => setWorkersDraft(event.target.value)}
            onBlur={() => void commitWorkers()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
          />
        </div>
      </SettingsRow>
    </>
  );
}
