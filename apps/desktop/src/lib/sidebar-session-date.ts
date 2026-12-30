const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Format the session's most recent update as a relative minute, hour, day, or a
 * calendar date. Anything more recent than a day keeps minute-level resolution.
 */
export function formatSessionLastReplyDate(
  value: string | undefined,
  now = new Date(),
  locale?: string,
): string {
  if (!value) return "";

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";

  const date = new Date(timestamp);
  const elapsed = now.getTime() - timestamp;

  try {
    const relative = new Intl.RelativeTimeFormat(locale || undefined, {
      numeric: "always",
    });

    if (elapsed >= 0 && elapsed < HOUR_MS) {
      return relative.format(-Math.floor(elapsed / MINUTE_MS), "minute");
    }

    if (elapsed >= 0 && elapsed < DAY_MS) {
      return relative.format(-Math.floor(elapsed / HOUR_MS), "hour");
    }

    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const replyDay = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    const daysAgo = Math.round((today - replyDay) / DAY_MS);

    if (daysAgo >= 0 && daysAgo <= 7) {
      return relative.format(-daysAgo, "day");
    }

    return new Intl.DateTimeFormat(locale || undefined, {
      month: "short",
      day: "numeric",
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(date);
  }
}
