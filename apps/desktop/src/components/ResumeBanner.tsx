import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../lib/api";
import {
  type StartupResumeOffer,
  resumeInterruptedTurns,
  startedSessionIds,
  startupResumeChoice,
} from "../lib/resume-interrupted";
import { useAppStore } from "../stores/app-store";
import { ResumeNotice } from "./ResumeNotice";

/**
 * Finishes the turns the previous run left running.
 *
 * With the setting on the queue runs on its own at startup — every candidate
 * is a model request on a turn that was already mid-flight when the app
 * closed, so nothing is asked of the user and no answer can be outwaited by a
 * countdown. The card, when the setting is off, only offers: it shows what is
 * unfinished and the same queue starts it when the user asks.
 *
 * The acknowledgement is partial: only the candidates that actually got on
 * the wire are removed from the journal, so a crash or a failed dispatch
 * leaves the rest to be offered again on the next start.
 */
export function ResumeBanner() {
  const [offer, setOffer] = useState<StartupResumeOffer | null>(null);
  /** One answer, however many clicks land before the card goes away. */
  const answered = useRef(false);

  // Read the setting once, when the offer arrives: flipping it later must not
  // resurrect an offer that was already handled. The setting is not in the
  // store; fetch it with the offer.
  useEffect(() => {
    let cancelled = false;
    void api
      .startupResumePending()
      .then(async (pending) => {
        let settingOn = true;
        try {
          const settings = await api.getSettings();
          settingOn = settings.resumeInterruptedTurnsOnStart !== false;
        } catch {
          // Default on when settings are unavailable.
        }
        if (cancelled) return;
        const choice = startupResumeChoice(pending, settingOn);
        if (choice === "none") return;
        // `startupResumePending` answers null when there is nothing to resume;
        // only "none" can follow, but the guard keeps the offer branches honest.
        if (!pending) return;
        if (choice === "auto") {
          // The setting is on: run the queue without asking.
          void resumeOffer(pending);
          return;
        }
        setOffer(pending);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const resume = useCallback(() => {
    if (answered.current || !offer) return;
    answered.current = true;
    setOffer(null);
    void resumeOffer(offer);
  }, [offer]);

  const decline = useCallback(() => {
    if (answered.current) return;
    answered.current = true;
    setOffer(null);
    // Declining the offer clears the whole journal: the user saw the work and
    // chose not to start it, so it must not be offered again.
    void api.acknowledgeStartupResume().catch(() => undefined);
  }, []);

  if (!offer) return null;

  return <ResumeNotice count={offer.sessions.length} onResume={resume} onDecline={decline} />;
}

/**
 * Walk the candidates and acknowledge only the ones that started.
 *
 * The store itself is the resume seam: it owns selection, the transcript and
 * the running-turn set the queue waits on. The queue waits for each dispatch
 * to report itself as running and then moves on, so a slow first turn does not
 * hold the rest of the queue.
 */
async function resumeOffer(offer: StartupResumeOffer): Promise<void> {
  try {
    const report = await resumeInterruptedTurns(offer.sessions, { store: useAppStore });
    // Only the candidates that actually started are cleared from the journal;
    // everything else stays for the next start.
    const started = startedSessionIds(report);
    if (started.length > 0) {
      void api.acknowledgeStartupResume(started).catch(() => undefined);
    }
  } catch {
    // A queue that throws acknowledges nothing: the next start retries.
  }
}
