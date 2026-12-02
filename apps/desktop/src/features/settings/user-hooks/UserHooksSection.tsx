/**
 * Settings → Agent → Tool hooks (ADR 0431).
 *
 * The host runs a user's own command around a tool call, and only when the SHA-256
 * of that command's text is trusted. This card is where the trust is granted: it
 * shows each hook's text, its digest, and one switch. Nothing here can run a hook,
 * and turning a switch off stops one from running — which is why the switch is the
 * whole surface rather than a run button.
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { shortHookHash } from "@pi-workspace/shared";
import type { UserHookRow } from "@pi-workspace/shared";
import { api } from "../../../lib/api";
import { Checkbox } from "../../../components/ui";
import { SettingsCard, SettingsRow } from "../primitives";

export function UserHooksSection() {
  const { t } = useTranslation();
  const [rows, setRows] = useState<UserHookRow[] | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.listHooks();
      setRows(result.hooks);
      setError(null);
    } catch (caught) {
      // A host that cannot list hooks is a fact the user needs: an empty list
      // would read as "no hooks configured", which is a different thing.
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (row: UserHookRow) => {
    setPending(row.hash);
    try {
      if (row.trusted) await api.untrustHook(row.hash);
      else await api.trustHook(row.hash);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPending(null);
    }
  };

  return (
    <SettingsCard title={t("settings.userHooks")} caption={t("settings.userHooksCaption")}>
      {error ? (
        <p className="settings-card-caption settings-user-hook-danger" role="alert">
          {t("settings.userHooksFailed", { message: error })}
        </p>
      ) : null}
      {rows === null && !error ? (
        <p className="settings-card-caption">{t("settings.userHooksLoading")}</p>
      ) : null}
      {rows !== null && rows.length === 0 ? (
        <p className="settings-card-caption">{t("settings.userHooksEmpty")}</p>
      ) : null}
      {rows?.map((row) => (
        <SettingsRow
          key={row.hash}
          title={`${row.event} · ${row.matcher || "*"}`}
          description={`${row.action} · ${shortHookHash(row.hash)}`}
        >
          <Checkbox
            className="settings-user-hook-toggle"
            checked={row.trusted}
            disabled={pending === row.hash}
            label={
              row.trusted
                ? t("settings.userHooksTrusted")
                : t("settings.userHooksUntrusted")
            }
            aria-label={t("settings.userHooksTrustLabel", { action: row.action })}
            onChange={() => void toggle(row)}
          />
        </SettingsRow>
      ))}
      <p className="settings-card-caption">{t("settings.userHooksTrustNote")}</p>
    </SettingsCard>
  );
}
