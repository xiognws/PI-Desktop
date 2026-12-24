import { useTranslation } from "react-i18next";

import { IconClose, IconRefresh } from "./icons";
import { Button } from "./ui";

/**
 * The offer the previous run's unfinished turns get.
 *
 * It only asks. There is no countdown, no progress state, and no disabled
 * answer: a card that cannot be dismissed is a modal the user never agreed to,
 * and a card that dismisses itself takes the choice away. Both actions stay
 * available for as long as the card is up — the caller hides it as soon as one
 * is clicked.
 *
 * Reuses the update notice's shell rather than inventing a second toast: same
 * corner, same stacking, one visual language for "the app has something to say".
 */
export function ResumeNotice({
  count,
  onResume,
  onDecline,
}: {
  count: number;
  onResume: () => void;
  onDecline: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="update-notice resume-notice"
      data-resume-state="offered"
    >
      <div className="update-notice-icon" aria-hidden="true">
        <IconRefresh className="size-4" />
      </div>

      <div className="update-notice-body">
        <div className="update-notice-title">{t("startupResume.title")}</div>
        <div className="update-notice-message">{t("startupResume.message", { n: count })}</div>
        <div className="update-notice-actions">
          <Button size="sm" onClick={onResume}>
            {t("startupResume.resumeNow")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onDecline}>
            {t("startupResume.dismiss")}
          </Button>
        </div>
      </div>

      <button
        type="button"
        className="update-notice-dismiss"
        aria-label={t("startupResume.dismiss")}
        onClick={onDecline}
      >
        <IconClose className="size-4" />
      </button>
    </div>
  );
}
