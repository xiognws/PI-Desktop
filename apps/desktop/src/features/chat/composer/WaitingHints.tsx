import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconSparkles } from "../../../components/icons";
import { reducedMotion } from "../../../lib/motion-spring";
import {
  WAITING_HINT_ROTATION_MS,
  nextWaitingHintIndex,
  waitingHintAt,
} from "../../../lib/waiting-hints";

/**
 * One calm tip in the composer's environment row, on the left of the location
 * and branch. The line is resident while the setting is on — the row keeps its
 * single height whether or not a turn is running, so the transcript above the
 * composer never moves — and it advances on a local timer for as long as it is
 * on screen, so a line that never changes does not read as a frozen label.
 * Nothing here is fetched, and nothing depends on the request succeeding.
 *
 * With reduced motion the rotation stops, because text that changes on its own
 * is motion too.
 */
export function WaitingHints() {
  const { t } = useTranslation();
  const [index, setIndex] = useState(0);
  // The index runs from mount: the setting owns the line's presence, so no
  // phase has to tell it whether a reader is waiting.
  useEffect(() => {
    if (reducedMotion()) return;
    const timer = window.setInterval(
      () => setIndex(nextWaitingHintIndex),
      WAITING_HINT_ROTATION_MS,
    );
    return () => window.clearInterval(timer);
  }, []);

  const hint = waitingHintAt(index);
  return (
    <span className="composer-waiting-hint">
      <IconSparkles size={12} aria-hidden />
      <span key={hint} className="composer-waiting-hint-text" data-hint={hint}>
        {t(hint)}
      </span>
    </span>
  );
}
