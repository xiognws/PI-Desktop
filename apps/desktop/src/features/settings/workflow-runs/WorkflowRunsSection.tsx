/**
 * Settings → Agent → Workflow runs (ADR 0433).
 *
 * A run is over by the time anyone looks at it, so this shows the record rather than
 * a live view: which document ran, when, and — the only question worth asking about
 * a failed run of six — which step stopped it. A record that cannot be read is shown
 * as unreadable, never dropped: it is evidence, not a cache.
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatRunTime } from "@pi-workspace/shared";
import type { WorkflowRunRow } from "@pi-workspace/shared";
import { Badge } from "../../../components/ui";
import { api } from "../../../lib/api";
import { SettingsCard, SettingsRow } from "../primitives";

export function WorkflowRunsSection() {
  const { t } = useTranslation();
  const [rows, setRows] = useState<WorkflowRunRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.listWorkflowRuns();
      setRows(result.runs);
      setError(null);
    } catch (caught) {
      // "No runs" and "could not read runs" are different facts about the same
      // screen, and only one of them means nothing was run.
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <SettingsCard
      title={t("settings.workflowRuns")}
      caption={t("settings.workflowRunsCaption")}
    >
      {error ? (
        <p className="settings-card-caption settings-user-hook-danger" role="alert">
          {t("settings.workflowRunsFailed", { message: error })}
        </p>
      ) : null}
      {rows === null && !error ? (
        <p className="settings-card-caption">{t("settings.workflowRunsLoading")}</p>
      ) : null}
      {rows !== null && rows.length === 0 ? (
        <p className="settings-card-caption">{t("settings.workflowRunsEmpty")}</p>
      ) : null}
      {rows?.map((row) => (
        <SettingsRow
          key={row.runId}
          title={`${row.workflowId ?? row.runId} · ${formatRunTime(row.startedAt ?? row.updatedAt)}`}
          description={
            row.unreadable
              ? t("settings.workflowRunsUnreadable")
              : [
                  row.steps !== undefined
                    ? t("settings.workflowRunsSteps", { count: row.steps })
                    : null,
                  row.failedStep
                    ? t("settings.workflowRunsFailedAt", { step: row.failedStep })
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
          }
        >
          {row.unreadable ? (
            <Badge tone="warning">{t("settings.workflowRunsUnreadableBadge")}</Badge>
          ) : row.failedStep ? (
            <Badge tone="error">{t("settings.workflowRunsFailedBadge")}</Badge>
          ) : row.finished ? (
            <Badge tone="success">{t("settings.workflowRunsDoneBadge")}</Badge>
          ) : (
            <Badge tone="neutral">{t("settings.workflowRunsOpenBadge")}</Badge>
          )}
        </SettingsRow>
      ))}
      <p className="settings-card-caption">{t("settings.workflowRunsNote")}</p>
    </SettingsCard>
  );
}
