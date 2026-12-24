import { IPC } from "@pi-desktop/shared";

import type { StartupResumeTracker } from "../runtime/startup-resume";
import type { IpcRegistrar } from "./types";

/**
 * The startup resume surface: one read, one acknowledgement.
 *
 * It is deliberately two calls rather than "give me and forget". The renderer
 * decides whether to resume — the setting lives there — and only then says so.
 * A crash between the two repeats the offer, which is the safe direction: the
 * renderer re-checks each turn before running it.
 */
export function registerStartupIpc({
  registrar,
  startupResume,
}: {
  registrar: IpcRegistrar;
  startupResume: StartupResumeTracker;
}): void {
  registrar.handleWithEvent(IPC.invoke.startupResumePending, async () => {
    const pending = startupResume.pending();
    if (!pending) return null;
    return {
      takenAt: pending.takenAt,
      clean: pending.clean,
      sessions: pending.sessions,
    };
  });

  // Optional { sessionIds } narrows the acknowledgement to the candidates the
  // queue actually started; omitted keeps the legacy "clear everything" shape.
  registrar.handleWithEvent(IPC.invoke.startupResumeAcknowledge, async (_event, payload) => {
    const sessionIds = Array.isArray(payload?.sessionIds)
      ? payload.sessionIds.filter((id: unknown): id is string => typeof id === "string")
      : undefined;
    startupResume.acknowledge(sessionIds);
    return { ok: true };
  });
}
