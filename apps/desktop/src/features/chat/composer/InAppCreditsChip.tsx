import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  inAppProviderSurfaceFor,
  shouldPollCredits,
  useInAppProviderCredits,
  useInAppProviderSurfaces,
  type InAppProviderSurface,
} from "../../../lib/in-app-credits";
import { creditsChipView, formatCreditsAmount } from "../../../lib/in-app-credits-visibility";

/**
 * Remaining balance of the built-in gateway account.
 *
 * It exists only while the model selected for this chat is served by the
 * in-app gateway, so it reads as what the next turn will spend rather than an
 * unrelated number in the toolbar. Any other provider hides it entirely.
 */
export function InAppCreditsChip({
  providerId,
  runActive = false,
}: {
  providerId?: string;
  /** Refreshes the balance as soon as the running turn finishes spending. */
  runActive?: boolean;
}) {
  const surfaces = useInAppProviderSurfaces();
  const surface = inAppProviderSurfaceFor(surfaces, providerId);
  if (!surface?.providerId) return null;
  return (
    <InAppCreditsBalance
      providerId={surface.providerId}
      surface={surface}
      runActive={runActive}
    />
  );
}

function InAppCreditsBalance({
  providerId,
  surface,
  runActive,
}: {
  providerId: string;
  surface: InAppProviderSurface;
  runActive: boolean;
}) {
  const { t } = useTranslation();
  const { result, refresh } = useInAppProviderCredits(providerId, {
    polling: shouldPollCredits([surface], providerId),
  });
  const wasActive = useRef(runActive);
  useEffect(() => {
    if (wasActive.current && !runActive) refresh();
    wasActive.current = runActive;
  }, [runActive, refresh]);
  const view = creditsChipView({ providerId, surface, result });
  if (!view) return null;
  const label = t("chat.creditsRemaining", {
    credits: formatCreditsAmount(view.total),
  });
  const accounts = view.accounts.map((account) =>
    account.size > 0
      ? t("chat.creditsAccount", {
          name: account.name,
          remain: formatCreditsAmount(account.remain),
          size: formatCreditsAmount(account.size),
        })
      : t("chat.creditsAccountRemain", {
          name: account.name,
          remain: formatCreditsAmount(account.remain),
        }),
  );
  const tooltip = accounts.length > 0 ? `${label} · ${accounts.join(" · ")}` : label;
  return (
    <span className="composer-credits-chip" title={tooltip} aria-label={tooltip}>
      {label}
    </span>
  );
}
