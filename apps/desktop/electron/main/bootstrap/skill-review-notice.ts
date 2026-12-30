import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import type { AgentEventEnvelope } from "@pi-desktop/shared";

type SkillReviewAnnouncementDeps = {
  /** The display locale Main resolved for its own catalogs. */
  getLocale: () => string | null | undefined;
  /** Delivers one toast payload to the focused renderer. */
  toast: (payload: { message: string }) => void;
};

/**
 * A review that changed the library says so.
 *
 * The fork's writes are ordinary tool calls, on a run the transcript never
 * shows, so a toast is the only way the pass becomes visible. A review that
 * found nothing stays silent: that is the normal answer, and only the log
 * needs it.
 */
export function createSkillReviewAnnouncement(
  deps: SkillReviewAnnouncementDeps,
): (envelope: AgentEventEnvelope) => void {
  return (envelope: AgentEventEnvelope): void => {
    if (envelope.event.type !== "skill_review") return;
    const event = envelope.event;
    if (event.outcome !== "applied" || !event.actions?.length) return;
    // Main has no react-i18next instance; the catalogs are the supported path
    // here (same as the application menu).
    const dict = catalogs[resolveLocale(deps.getLocale())] as unknown as {
      settings?: Record<string, string>;
    };
    const notice = (dict.settings?.skillReviewNotice ?? "Self-improvement review: {{detail}}").replace(
      "{{detail}}",
      event.actions.join(" · "),
    );
    deps.toast({ message: notice });
  };
}
