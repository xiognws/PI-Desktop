import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/ui";
import { api } from "../../lib/api";
import { useAppFeatures } from "../../lib/app-features";

/**
 * Marketplace entry that launches the bundled AutoTest workbench.
 *
 * The workbench is an optional payload, not a renderer feature, so this entry
 * renders only when the running build's `AppFeatures.autotest` is true — the
 * same source the sidebar entry and the workbench page gate on. Builds shipped
 * without the payload never see it.
 */
export function AutotestEntry({ t: injected }: { t?: TFunction } = {}) {
  const { t: localT } = useTranslation();
  const t = injected ?? localT;
  const cachedFeatures = useAppFeatures();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);

  // Resolve the build's features for this entry itself so a build that cannot
  // answer leaves nothing behind; the shared cache keeps it to one round trip.
  useEffect(() => {
    if (cachedFeatures !== null) {
      setAvailable(cachedFeatures.autotest);
      return;
    }
    let live = true;
    api
      .getFeatures()
      .then((features) => {
        if (live) setAvailable(features.autotest);
      })
      .catch(() => {
        if (live) setAvailable(false);
      });
    return () => {
      live = false;
    };
  }, [cachedFeatures]);

  if (!available) return null;

  const open = async () => {
    setFailed(false);
    setOpening(true);
    try {
      await api.autotestWorkbenchOpenWindow();
    } catch {
      // Keep the failure visible: a silent no-op looks like a broken button.
      setFailed(true);
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="marketplace-autotest-entry" data-autotest-entry="market">
      <div className="marketplace-autotest-entry-text">
        <div className="marketplace-autotest-entry-title">
          {t("plugins.autotestEntryTitle")}
        </div>
        <p className="marketplace-autotest-entry-description">
          {t("plugins.autotestEntryDescription")}
        </p>
        {failed && (
          <p className="marketplace-autotest-entry-error" role="alert">
            {t("plugins.autotestEntryFailed")}
          </p>
        )}
      </div>
      <Button variant="secondary" disabled={opening} onClick={() => void open()}>
        {opening ? t("plugins.autotestEntryOpening") : t("plugins.autotestEntryOpen")}
      </Button>
    </div>
  );
}
