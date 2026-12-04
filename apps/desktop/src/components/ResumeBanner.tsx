import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../lib/api";
import { RESUME_COUNTDOWN_SECONDS, resumeInterruptedTurns } from "../lib/resume-interrupted";
import { useAppStore } from "../stores/app-store";
import { Button } from "./ui";
import { IconClose, IconRefresh } from "./icons";

type PendingResume = {
  takenAt: number;
  clean: boolean;
  sessions: Array<{ sessionId: string; turnId: string }>;
};

/**
 * Offers to finish the turns the last run left running.
 *
 * The countdown is the safety valve: a resume really dispatches model calls, and
 * a launch the user did not want — a second window, a quick look at a setting —
 * must not spend tokens before it can be cancelled. Ten seconds is long enough to
 * read the count and stop it, short enough that the ordinary launch needs no click.
 *
 * Reuses the update notice's shell rather than inventing a second toast: same
 * corner, same stacking, one visual language for "the app has something to say".
 */
export function ResumeBanner() {
  const { t } = useTranslation();
  const enabled = useAppStore((state) => state.settings?.resumeInterruptedTurnsOnStart !== false);
  const [pending, setPending] = useState<PendingResume | null>(null);
  const [remaining, setRemaining] = useState(RESUME_COUNTDOWN_SECONDS);
  const [busy, setBusy] = useState(false);
  /** One dispatch, however many times an effect or a click tries to start it. */
  const dispatched = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void api
      .startupResumePending()
      .then((offer) => {
        if (cancelled || !offer) return;
        if (!enabled) {
          // The setting is off: consume the offer so it never comes back, and
          // leave the interrupted turns as history.
          void api.acknowledgeStartupResume().catch(() => undefined);
          return;
        }
        setRemaining(RESUME_COUNTDOWN_SECONDS);
        setPending(offer);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // `enabled` is read once, when the offer arrives; flipping the setting later
    // must not resurrect a resume that already declined.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = useCallback(async () => {
    if (dispatched.current) return;
    dispatched.current = true;
    setBusy(true);
    try {
      await resumeInterruptedTurns(pending?.sessions ?? [], {
        // The store itself is the resume seam: it owns selection, the transcript
        // and the running-turn set the queue waits on.
        store: useAppStore,
      });
    } finally {
      await api.acknowledgeStartupResume().catch(() => undefined);
      setPending(null);
      setBusy(false);
    }
  }, [pending]);

  const dismiss = useCallback(() => {
    if (busy) return;
    dispatched.current = true;
    void api.acknowledgeStartupResume().catch(() => undefined);
    setPending(null);
  }, [busy]);

  useEffect(() => {
    if (!pending || busy) return;
    if (remaining <= 0) {
      void run();
      return;
    }
    const timer = setTimeout(() => {
      setRemaining(remaining - 1);
    }, 1_000);
    return () => clearTimeout(timer);
  }, [pending, busy, remaining, run]);

  if (!pending) return null;

  const count = pending.sessions.length;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="update-notice resume-notice"
      data-resume-state={busy ? "running" : "counting"}
    >
      <div className="update-notice-icon" aria-hidden="true">
        <IconRefresh className="size-4" />
      </div>

      <div className="update-notice-body">
        <div className="update-notice-title">{t("startupResume.title")}</div>
        <div className="update-notice-message">
          {busy
            ? t("startupResume.running", { n: count })
            : t("startupResume.message", { n: count, seconds: remaining })}
        </div>
        <div className="update-notice-actions">
          <Button size="sm" onClick={() => void run()} disabled={busy}>
            {t("startupResume.resumeNow")}
          </Button>
          <Button size="sm" variant="ghost" onClick={dismiss} disabled={busy}>
            {t("startupResume.dismiss")}
          </Button>
        </div>
      </div>

      <button
        type="button"
        className="update-notice-close"
        aria-label={t("startupResume.dismiss")}
        onClick={dismiss}
        disabled={busy}
      >
        <IconClose className="size-4" />
      </button>
    </div>
  );
}
