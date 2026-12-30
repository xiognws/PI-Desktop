import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { refreshInAppProviderSurfaces, type InAppProviderSurface } from "../../lib/in-app-credits";
import { inAppProviderAdvice } from "../../lib/in-app-provider-advice";
import { Badge, SettingsToggle, TooltipButton } from "../../components/ui";
import { IconRefresh } from "../../components/icons";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

/**
 * The providers whose gateway is part of the image (ADR 0397).
 *
 * They are ordinary provider rows once the gateway is up, which is exactly why
 * they need a card of their own: the row looks like every other provider, and
 * the two things a user cannot see from it are whether the gateway is running
 * and where it listens. The switch is the persisted setting — turning it off
 * stops the gateway now and keeps it off on the next launch — so this card is
 * the only place either decision is visible.
 */
export function InAppProviderCard() {
  const { t } = useTranslation();
  const showToast = useAppStore((s) => s.showToast);
  const [providers, setProviders] = useState<InAppProviderSurface[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const result = await api.inAppProviders();
      setProviders(result.providers ?? []);
    } catch {
      // Main answers with a state, never an error; a missing host during boot is
      // the one case that throws, and the card simply stays empty until mount.
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggle = useCallback(
    async (provider: InAppProviderSurface, enabled: boolean) => {
      if (busy) return;
      setBusy(provider.id);
      try {
        const result = await api.setInAppProviderEnabled({
          providerId: provider.id,
          enabled,
        });
        setProviders(result.providers ?? []);
        // The composer credit chip keys off the registered provider row, which
        // changes when the gateway starts or stops here. The model picker also
        // re-reads the provider list, in case the main-process event was dropped.
        refreshInAppProviderSurfaces();
        void useAppStore.getState().refreshProviderList().catch(() => undefined);
      } catch (cause) {
        showToast(cause instanceof Error ? cause.message : String(cause), {
          variant: "error",
        });
      } finally {
        setBusy(null);
      }
    },
    [busy, showToast],
  );

  // Re-probe one row on demand: the gateway throws its cached credential away and
  // reads the signed-in desktop app again, which is the only way out of a stale
  // sign-in without switching the provider off and back on. It answers with the
  // whole list, so this updates the card exactly like the switch does.
  const checkAgain = useCallback(
    async (provider: InAppProviderSurface) => {
      if (busy) return;
      setBusy(provider.id);
      try {
        const result = await api.refreshInAppProvider({ providerId: provider.id });
        setProviders(result.providers ?? []);
        refreshInAppProviderSurfaces();
        void useAppStore.getState().refreshProviderList().catch(() => undefined);
      } catch (cause) {
        showToast(cause instanceof Error ? cause.message : String(cause), {
          variant: "error",
        });
      } finally {
        setBusy(null);
      }
    },
    [busy, showToast],
  );

  if (!loaded || providers.length === 0) return null;

  return (
    <SettingsCard
      title={t("settings.inAppProviders")}
      caption={t("settings.inAppProvidersCaption")}
    >
      {providers.map((provider) => {
        const running = provider.running && provider.enabled;
        // One decision, shared: which of the three empty states this is, and whether
        // it is the user's to fix. `unknown` stays silent — it is not a claim that
        // anything is wrong.
        const account = provider.account;
        const advice = inAppProviderAdvice({
          running,
          models: provider.models,
          ...(account === undefined ? {} : { account }),
          ...(provider.credential === undefined ? {} : { credential: provider.credential }),
        });
        // A reason code the gateway sends is for a machine; the two it uses have a
        // sentence each, and anything newer falls through as the code itself rather
        // than disappearing.
        const signedOutReason = (input: { reason: string; reasonCode?: string }): string =>
          input.reasonCode === "no-credential"
            ? t("settings.inAppProviderReasonNoCredential")
            : input.reason;
        const detail = [
          running
            ? t("settings.inAppProviderPortDetail", {
                port: provider.port,
                models: provider.models,
              })
            : provider.enabled && provider.reason
              ? t("settings.inAppProviderGatewayDown", { reason: provider.reason })
              : undefined,
          advice?.kind === "desktop-app-missing"
            ? t(
                advice.searched === "complete"
                  ? "settings.inAppProviderDesktopAppMissingSearched"
                  : "settings.inAppProviderDesktopAppMissing",
                { app: provider.label },
              )
            : advice?.kind === "signed-out"
              ? t("settings.inAppProviderSignedOut", {
                  app: provider.label,
                  reason: signedOutReason(advice),
                })
              : advice?.kind === "no-models"
                ? t("settings.inAppProviderNoModels")
                : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join(" · ");
        return (
          <SettingsRow
            key={provider.id}
            title={provider.label}
            detail={detail === "" ? undefined : detail}
            description={t("settings.inAppProviderToggleDescription", {
              port: provider.port,
              app: provider.label,
            })}
          >
            <div className="settings-row-actions">
              <Badge tone={running ? "success" : "neutral"}>
                {running
                  ? t("settings.inAppProviderRunning")
                  : t("settings.inAppProviderStopped")}
              </Badge>
              <TooltipButton
                tooltip={t("settings.inAppProviderCheckAgain")}
                className="settings-icon-button"
                disabled={busy !== null}
                onClick={() => void checkAgain(provider)}
              >
                <IconRefresh
                  size={14}
                  className={busy === provider.id ? "is-spinning" : undefined}
                />
              </TooltipButton>
              <SettingsToggle
                checked={provider.enabled}
                busy={busy === provider.id}
                label={t("settings.inAppProviderToggle")}
                onChange={() => void toggle(provider, !provider.enabled)}
              />
            </div>
          </SettingsRow>
        );
      })}
    </SettingsCard>
  );
}
