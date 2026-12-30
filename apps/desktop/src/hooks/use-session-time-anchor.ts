import { useEffect, useState } from "react";

const MINUTE_MS = 60 * 1000;

/**
 * A clock that advances on every minute boundary while `enabled`, so a relative
 * timestamp never shows a stale minute. Disabled rows hold no timer.
 */
export function useSessionTimeAnchor(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      setNow(Date.now());
      schedule();
    };
    const schedule = () => {
      timer = setTimeout(tick, MINUTE_MS - (Date.now() % MINUTE_MS));
    };

    setNow(Date.now());
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled]);

  return now;
}
