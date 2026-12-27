import { useEffect, useState } from "react";

import { Button } from "../../components/ui";
import { api } from "../../lib/api";
import type { PluginsPageModel } from "./usePluginsPage";

/**
 * The AutoTest workbench entry, offered at the top of the plugin market.
 *
 * AutoTest is not a plugin — it runs beside the main window as its own
 * workbench — so it is a distinct entry above the market list rather than a
 * card inside it.
 *
 * The surface is optional: the main process decides at startup whether this
 * build carries it, from what is on disk. Until that answer arrives, and for
 * good on a build without it, the entry renders nothing rather than a control
 * that cannot open.
 */
export function AutotestEntry({ t }: { t: PluginsPageModel["t"] }) {
  const [available, setAvailable] = useState(false);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void api
      .getFeatures()
      .then((features) => {
        if (active) setAvailable(features.autotest);
      })
      .catch(() => {
        // A build that cannot answer does not carry the surface. Treating the
        // failure as "absent" keeps the market free of a button that throws on
        // click, and the error stays out of the user's way.
        if (active) setAvailable(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!available) return null;

  const open = () => {
    setOpening(true);
    setFailed(false);
    void api
      .autotestWorkbenchOpenWindow()
      .catch(() => setFailed(true))
      .finally(() => setOpening(false));
  };

  return (
    <section
      className="plugins-autotest-entry"
      aria-labelledby="plugins-autotest-entry-title"
    >
      <div className="plugins-autotest-entry-copy">
        <h3 className="plugins-autotest-entry-title" id="plugins-autotest-entry-title">
          {t("plugins.autotestEntryTitle")}
        </h3>
        <p className="plugins-autotest-entry-description">
          {t("plugins.autotestEntryDescription")}
        </p>
        {failed ? (
          <p className="plugins-autotest-entry-error" role="alert">
            {t("plugins.autotestEntryFailed")}
          </p>
        ) : null}
      </div>
      <Button type="button" variant="primary" size="sm" disabled={opening} onClick={open}>
        {opening ? t("plugins.autotestEntryOpening") : t("plugins.autotestEntryOpen")}
      </Button>
    </section>
  );
}
